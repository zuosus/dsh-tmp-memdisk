#!/usr/bin/env bash
# tmpguard — 受监管的 RAM disk（memdisk 第一层）
#
# 职责：把临时写入收进内存盘；在水位线告警；空闲时把内容溢写到磁盘并腾空内存盘；
#       每一步都留下可追查的 JSON 报告。
#
# 明确的能力边界（实测，见 README）：
#   * APFS RAM disk 写满 = ENOSPC，内核不会把它溢到 swap。
#   * 挂载期间内存被持有，无法部分回收；只能清空内容来腾出空间。
#   * 因此本脚本在"水线 + 空闲"时主动排水，避免跑到 ENOSPC 把测试打挂。
#
# 用法：
#   tmpguard.sh start      前台守护循环
#   tmpguard.sh once       只检查一次（水位 + 报告）
#   tmpguard.sh drain      立即排水到磁盘溢出目录
#   tmpguard.sh status     打印当前状态
#   tmpguard.sh create     确保卷存在
#   tmpguard.sh destroy    卸载并删除卷
#   tmpguard.sh spill-stat 溢出目录占用统计

set -uo pipefail

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CONF="${TMPGUARD_CONF:-$SELF_DIR/tmpguard.conf}"

# ---- 默认值（可被 conf 覆盖）----
VOL_NAME="DSHTmp"
VOL_SIZE="2GB"
MNT="/Volumes/DSHTmp"
WARN_PCT=55        # 告警水位（%）
CRIT_PCT=80        # 强制排水水位（%）
IDLE_MINS=1        # 判定"空闲"的窗口：最近 N 分钟无写入
INTERVAL=10        # 轮询间隔（秒）
# 插件自有数据目录：$DSH_HOME/plugins/dsh-tmp-memdisk/
PLUGIN_DATA="${DSH_HOME:-$HOME/.dsh}/plugins/dsh-tmp-memdisk"
SPILL_ROOT="$PLUGIN_DATA/spill"
LOG_DIR="$PLUGIN_DATA/logs"
KEEP_REPORTS=100

# ---- 回收策略（2026-12-01 实测后新增；与 src/host/reclaim.js 同一套规则）----
REAP_MINS=10          # 一个一级条目「多久没被动过」才算陈旧
REAP_MAX_PER_TICK=200 # 每轮最多搬多少条，避免一个 tick 变成 I/O 风暴
REAP_MIN_COUNT=100    # 陈旧条目攒够这么多就顺手清一批（与水位无关的房子打扫）
SPILL_MAX_MB=2048     # 溢出目录总量上限
SPILL_TTL_DAYS=7      # 溢出目录保质期
LOW_PCT=40            # 排水目标下限：搬到这个水位就停手

[ -f "$CONF" ] && . "$CONF"

# ---- RAM disk 后端：系统自带 hdiutil + diskutil，无第三方依赖 ----
# VOL_SIZE 支持 "2GB"/"512MB"/裸数字（按 MB）；GB 按 1000MB 计，与 TmpDisk 旧行为一致
vol_size_mb() {
  local v="${1:-2GB}" n unit
  n=$(printf '%s' "$v" | sed 's/[^0-9.].*$//')
  unit=$(printf '%s' "$v" | sed 's/^[0-9.]*//;s/[0-9.]*$//;s/^[0-9.]*//' | tr '[:lower:]' '[:upper:]')
  case "$unit" in
    GB|G) printf '%s' $(( ${n%.*} * 1000 )) ;;
    *)    printf '%s' "${n%.*}" ;;
  esac
}

mkdir -p "$LOG_DIR" "$SPILL_ROOT"

ts()   { date '+%Y-%m-%dT%H:%M:%S%z'; }
stamp(){ date '+%Y%m%d-%H%M%S'; }
log()  { printf '[%s] %s\n' "$(date '+%H:%M:%S')" "$*"; }

notify() { # notify <title> <message>
  local t="$1" m="$2"
  if command -v terminal-notifier >/dev/null 2>&1; then
    terminal-notifier -title "$t" -message "$m" -sound Basso >/dev/null 2>&1 && return 0
  fi
  osascript -e "display notification \"${m//\"/\\\"}\" with title \"${t//\"/\\\"}\" sound name \"Basso\"" >/dev/null 2>&1 || true
}

volume_mounted() {
  [ -d "$MNT" ] && mount | grep -q " on $MNT "
}

ensure_volume() {
  volume_mounted && return 0
  local mb sectors disk_id
  mb=$(vol_size_mb "$VOL_SIZE")
  sectors=$(( mb * 2048 ))   # hdiutil ram:// 按 512 字节扇区计数
  log "创建内存盘 $VOL_NAME (${mb}MB / ${sectors} sectors)"
  disk_id=$(hdiutil attach -nomount "ram://$sectors" 2>/dev/null | head -1 | awk '{print $1}')
  case "$disk_id" in
    /dev/disk*) : ;;
    *) log "ERROR: hdiutil 创建 RAM disk 失败"; return 1 ;;
  esac
  if ! diskutil eraseDisk APFS "$VOL_NAME" "$disk_id" >/dev/null 2>&1; then
    log "ERROR: diskutil eraseDisk 失败，弹出 $disk_id"
    hdiutil detach "$disk_id" >/dev/null 2>&1 || true
    return 1
  fi
  sleep 1
  if volume_mounted; then
    log "内存盘就绪: $MNT"
  else
    log "ERROR: 内存盘挂载失败"
    return 1
  fi
}

# 输出 "total_mb used_mb pct"
usage() {
  df -m "$MNT" 2>/dev/null | tail -1 | awk '{p=$5; gsub(/%/,"",p); print $2, $3, p}'
}

active_writer() {
  # 有输出 = 最近 IDLE_MINS 分钟内有文件被写入
  # 排除 .fseventsd / .Spotlight-V100 等系统目录，它们会一直写，导致永远判定为"活跃"
  [ -n "$(find "$MNT" -type f -mmin -"$IDLE_MINS" -not -path '*/.*' -print -quit 2>/dev/null)" ]
}

# 本轮可搬的陈旧条目：写入全局 STALE_LIST / STALE_COUNT。
#
# 判据与 src/host/reclaim.js 一致——只看**年龄**，不看水位：
#   * 顶级 mtime 已过 REAP_MINS 才进入候选（一条 find，便宜）；
#   * 候选还要再往下看一眼：里面有 REAP_MINS 内写过的东西就当成"活"的，
#     整个目录都不碰。正在跑的测试就是这样被保护住的（实测排水整盘搬走会让
#     它后续 open() 全部 ENOENT：94 次写里 60 次失败）。
# 每轮最多收 REAP_MAX_PER_TICK 条：从几千条积压里恢复也要保证单个 tick 不卡死。
STALE_LIST=""
STALE_COUNT=0
collect_stale() {
  local limit="${1:-$REAP_MAX_PER_TICK}" entry name
  STALE_LIST=""
  STALE_COUNT=0
  while IFS= read -r entry; do
    [ "$STALE_COUNT" -ge "$limit" ] && break
    name=$(basename "$entry")
    case "$name" in .*) continue ;; esac
    if [ -d "$entry" ] && [ -n "$(find "$entry" -mindepth 1 -maxdepth 2 -mmin -"$REAP_MINS" -not -path '*/.*' -print -quit 2>/dev/null)" ]; then
      continue
    fi
    STALE_LIST="${STALE_LIST}${name}
"
    STALE_COUNT=$((STALE_COUNT + 1))
  done < <(find "$MNT" -mindepth 1 -maxdepth 1 -mmin +"$REAP_MINS" -print 2>/dev/null)
}

# 日常收割：与水位无关。残留长期堆着、水位又只有 20%，排水永远等不到，
# 于是内存盘里的条目数只增不减（本机实测 4028 个 dsh-*，其中 3615 个已超龄）。
reap_stale() {
  local pct dest moved=0 name
  [ "$STALE_COUNT" -gt 0 ] || return 0
  if [ "$STALE_COUNT" -lt "${REAP_MIN_COUNT:-100}" ]; then return 0; fi
  dest="$SPILL_ROOT/$(stamp)-reap"
  mkdir -p "$dest" || return 0
  while IFS= read -r name; do
    [ -z "$name" ] && continue
    mv "$MNT/$name" "$dest"/ 2>/dev/null && moved=$((moved + 1))
  done <<<"$STALE_LIST"
  if [ "$moved" -gt 0 ]; then
    log "收割：搬走 $moved 个陈旧条目 → $dest"
  else
    rmdir "$dest" 2>/dev/null || true
  fi
}

# 溢出目录的 GC：先按保质期删，再按总量上限从最旧的删到上限以内。
# 搬走不是删除——不管它，磁盘上的溢出目录就会一直长（本机实测 992MB）。
prune_spill() {
  local max="${SPILL_MAX_MB:-2048}" ttl="${SPILL_TTL_DAYS:-7}" before after dir size
  [ -d "$SPILL_ROOT" ] || return 0
  before=$(du -sm "$SPILL_ROOT" 2>/dev/null | awk '{print $1}')
  find "$SPILL_ROOT" -mindepth 1 -maxdepth 1 -type d -mtime +"$ttl" -exec rm -rf {} + 2>/dev/null
  size=$(du -sm "$SPILL_ROOT" 2>/dev/null | awk '{print $1}')
  if [ "${size:-0}" -gt "$max" ]; then
    while IFS= read -r dir; do
      [ -z "$dir" ] && continue
      size=$(du -sm "$SPILL_ROOT" 2>/dev/null | awk '{print $1}')
      [ "${size:-0}" -le "$max" ] && break
      rm -rf "$dir"
    done < <(find "$SPILL_ROOT" -mindepth 1 -maxdepth 1 -type d -print0 2>/dev/null | xargs -0 ls -dt 2>/dev/null | tail -n +1)
  fi
  after=$(du -sm "$SPILL_ROOT" 2>/dev/null | awk '{print $1}')
  if [ "${before:-0}" != "${after:-0}" ]; then
    log "溢出目录 GC: ${before:-0}MB → ${after:-0}MB (上限 ${max}MB / 保质期 ${ttl} 天)"
  fi
}

top_entries_json() { # top N 大目录，产出 JSON 数组
  local n="${1:-5}" out="" p mb sep=""
  while IFS=$'\t' read -r mb p; do
    [ -z "${p:-}" ] && continue
    out+="${sep}{\"path\":\"$(json_escape "$(basename "$p")")\",\"mb\":$mb}"
    sep=","
  done < <(du -mx "$MNT"/* 2>/dev/null | sort -rn | head -"$n")
  printf '[%s]' "$out"
}

json_escape() {
  local s="$1"
  s="${s//\\/\\\\}"; s="${s//\"/\\\"}"; s="${s//$'\n'/\\n}"; s="${s//$'\t'/\\t}"
  printf '%s' "$s"
}

REPORT_ENTRIES=""
REPORT_TOP=""

capture_snapshot() {
  REPORT_ENTRIES=$(find "$MNT" -mindepth 1 -maxdepth 1 -not -name '.*' 2>/dev/null | wc -l | tr -d ' ')
  REPORT_TOP=$(top_entries_json 5)
}

write_report() { # write_report <reason> <pct> <total_mb> <used_mb> <drained:0|1> <spill_dir> <spilled_mb>
  local reason="$1" pct="$2" total="$3" used="$4" drained="$5" spill="$6" spilled="$7"
  local f="$LOG_DIR/report-$(stamp).json" entries top
  entries="${REPORT_ENTRIES:-$(find "$MNT" -mindepth 1 -maxdepth 1 2>/dev/null | wc -l | tr -d ' ')}"
  top="${REPORT_TOP:-$(top_entries_json 5)}"
  {
    printf '{\n'
    printf '  "ts": "%s",\n' "$(ts)"
    printf '  "event": "%s",\n' "$reason"
    printf '  "volume": "%s",\n' "$MNT"
    printf '  "total_mb": %s,\n' "${total:-0}"
    printf '  "used_mb": %s,\n' "${used:-0}"
    printf '  "pct": %s,\n' "${pct:-0}"
    printf '  "entries": %s,\n' "$entries"
    printf '  "top": %s,\n' "$top"
    printf '  "drained": %s,\n' "$([ "$drained" = 1 ] && echo true || echo false)"
    printf '  "spilled_mb": %s,\n' "${spilled:-0}"
    printf '  "spill_dir": "%s"\n' "$(json_escape "$spill")"
    printf '}\n'
  } > "$f"
  log "报告已写入: $f"
  prune_reports
}

prune_reports() {
  local n
  n=$(find "$LOG_DIR" -name 'report-*.json' 2>/dev/null | wc -l | tr -d ' ')
  if [ "$n" -gt "$KEEP_REPORTS" ]; then
    find "$LOG_DIR" -name 'report-*.json' 2>/dev/null | sort | head -n "$((n - KEEP_REPORTS))" | while read -r f; do rm -f "$f"; done
  fi
}

do_drain() { # do_drain <reason>
  local reason="$1" total used pct before_mb dest
  read -r total used pct <<<"$(usage)"
  [ -z "${total:-}" ] && { log "卷未挂载，跳过排水"; return 1; }
  before_mb="$used"

  dest="$SPILL_ROOT/$(stamp)-$reason"
  mkdir -p "$dest"
  capture_snapshot
  log "排水 → $dest (排水前 ${used}MB / ${total}MB, ${pct}%)"

  # 只搬陈旧条目，并且搬到 LOW_PCT 就停手。
  # 老实现是"整盘全搬"：会搬走正在跑的构建/测试的目录（实测让写入方在 94 次
  # 尝试里吃到 60 次 ENOENT），也把「排水」变成一次性把整个内存盘倒到磁盘上。
  local moved=0 name
  while IFS= read -r name; do
    [ -z "$name" ] && continue
    read -r total used pct <<<"$(usage)"
    [ "${pct:-0}" -le "${LOW_PCT:-40}" ] && break
    mv "$MNT/$name" "$dest"/ 2>/dev/null && moved=$((moved + 1))
  done <<<"$STALE_LIST"

  local spilled
  spilled=$(du -sm "$dest" 2>/dev/null | awk '{print $1}')
  log "排水完成: 移动 $moved 项, 溢出 ${spilled:-0}MB"

  notify "tmpguard 已排水" "内存盘 ${pct}% → 已把 ${spilled:-0}MB 溢写到磁盘"
  write_report "drain-$reason" "$pct" "$total" "$before_mb" 1 "$dest" "${spilled:-0}"
}

STATE_FILE=""

state_or_ok() { # 读取上一次状态，缺省 ok
  local s="ok"
  [ -n "$STATE_FILE" ] && [ -f "$STATE_FILE" ] && s="$(cat "$STATE_FILE" 2>/dev/null || echo ok)"
  printf '%s' "${s:-ok}"
}

set_state() { [ -n "$STATE_FILE" ] && printf '%s' "$1" > "$STATE_FILE"; }

check_once() {
  volume_mounted || { log "卷未挂载: $MNT"; return 1; }
  STATE_FILE="$LOG_DIR/.state"
  local total used pct prev
  read -r total used pct <<<"$(usage)"
  [ -z "${total:-}" ] && { log "无法读取用量"; return 1; }
  prev="$(state_or_ok)"

  log "水位 ${used}MB/${total}MB = ${pct}%  (warn=${WARN_PCT}% crit=${CRIT_PCT}%, 上次=${prev})"

  # 每一轮都做与水位无关的两件事：采集陈旧条目、给溢出目录做 GC。
  collect_stale
  reap_stale || true
  prune_spill || true

  if [ "$pct" -ge "$CRIT_PCT" ]; then
    if [ "$STALE_COUNT" -gt 0 ]; then
      # 有陈旧条目可搬就不必等空闲：正在写的是新鲜内容，年龄门会把它们留下。
      notify "tmpguard 容量告急" "内存盘 ${pct}%，立即排水（只搬陈旧条目）"
      [ "$prev" = "crit" ] || write_report "critical" "$pct" "$total" "$used" 0 "" 0
      set_state crit
      do_drain "critical"
    else
      # 越线却无陈旧条目 = 全是刚写的。这不是"再等等"，而是容量或写入量的问题，
      # 必须明确说出来，否则用户只看到"满了但什么都没发生"。
      log "CRITICAL 但没有陈旧条目可搬：磁盘上全是新鲜写入（可能正在构建/测试）"
      [ "$prev" = "crit" ] || { notify "tmpguard 容量告急" "内存盘 ${pct}%，但内容都是刚写的，暂不搬动"; write_report "critical-no-stale" "$pct" "$total" "$used" 0 "" 0; }
      set_state crit
    fi
    return 0
  fi

  if [ "$pct" -ge "$WARN_PCT" ]; then
    if [ "$STALE_COUNT" -gt 0 ]; then
      [ "$prev" = "warn" ] || write_report "warn" "$pct" "$total" "$used" 0 "" 0
      log "已越过告警线：搬走陈旧条目（$STALE_COUNT 个），不碰正在写的"
      set_state warn
      do_drain "warn"
    else
      [ "$prev" = "warn" ] || { log "越过告警线但没有陈旧条目可搬"; write_report "warn-no-stale" "$pct" "$total" "$used" 0 "" 0; }
      set_state warn
    fi
    return 0
  fi

  if [ "$prev" != "ok" ]; then
    log "水位回落至正常"
    write_report "recovered" "$pct" "$total" "$used" 0 "" 0
  fi
  set_state ok
  log "水位正常"
}

status() {
  echo "volume : $MNT"
  echo "backend: hdiutil/diskutil (native)"
  echo "conf   : $CONF"
  if volume_mounted; then
    local total used pct
    read -r total used pct <<<"$(usage)"
    echo "mounted: yes  ${used}MB / ${total}MB = ${pct}%"
    echo "entries: $(find "$MNT" -mindepth 1 -maxdepth 1 2>/dev/null | wc -l | tr -d ' ')"
    echo "active : $(active_writer && echo yes || echo no)"
    collect_stale 1000 2>/dev/null || true
    echo "stale  : ${STALE_COUNT:-0} 个（>${REAP_MINS}min 未动，每轮最多搬 ${REAP_MAX_PER_TICK} 个）"
  else
    echo "mounted: no"
  fi
  echo "spill  : $(du -sh "$SPILL_ROOT" 2>/dev/null | awk '{print $1}')  ($SPILL_ROOT)  cap=${SPILL_MAX_MB}MB ttl=${SPILL_TTL_DAYS}d"
  echo "reports: $(find "$LOG_DIR" -name 'report-*.json' 2>/dev/null | wc -l | tr -d ' ')  ($LOG_DIR)"
}

spill_stat() {
  echo "溢出目录: $SPILL_ROOT"
  du -sh "$SPILL_ROOT" 2>/dev/null | awk '{print "总计: " $1}'
  [ -d "$SPILL_ROOT" ] && find "$SPILL_ROOT" -mindepth 1 -maxdepth 1 -type d 2>/dev/null | sort | tail -10 | while read -r d; do
    printf '%8s  %s\n' "$(du -sh "$d" 2>/dev/null | awk '{print $1}')" "$(basename "$d")"
  done
}

case "${1:-once}" in
  start)
    log "tmpguard 启动: $MNT  warn=${WARN_PCT}% crit=${CRIT_PCT}% interval=${INTERVAL}s idle=${IDLE_MINS}min"
    ensure_volume || exit 1
    trap 'log "收到退出信号"; exit 0' INT TERM
    while true; do
      check_once
      sleep "$INTERVAL"
    done
    ;;
  once)      ensure_volume && check_once ;;
  drain)     ensure_volume && do_drain "manual" ;;
  status)    status ;;
  create)    ensure_volume && echo "ok: $MNT" ;;
  destroy)
    if ! volume_mounted; then
      log "$VOL_NAME 未挂载，无需操作"
    else
      vol_dev=$(df "$MNT" 2>/dev/null | tail -1 | awk '{print $1}')
      base=$(printf '%s' "$vol_dev" | sed -E 's/s[0-9]+$//')
      diskutil unmount force "$MNT" >/dev/null 2>&1 || true
      if [ -n "$base" ] && hdiutil detach "$base" >/dev/null 2>&1; then
        log "已卸载 $VOL_NAME"
      else
        log "WARN: 卸载 $VOL_NAME 失败"
      fi
    fi
    ;;
  spill-stat) spill_stat ;;
  *)
    echo "用法: $0 {start|once|drain|status|create|destroy|spill-stat}" >&2
    exit 2
    ;;
esac
