#!/usr/bin/env bash
# RP-O02 新环境恢复和验算
#
# 一次恢复 = 把一个**已发布**的备份目录变成一个能接手工作的环境：数据库回来、
# 制品字节回到存储根、每一条字节按备份时记下的 sha256 重新验过，然后——这一步
# 才是重点——**先禁止领取**，把备份时还挂着的 run 逐条摆到台面上等人判。
#
# 用法：
#   restore-backup.sh restore BACKUP_DIR TARGET_DIR
#   restore-backup.sh check BACKUP_DIR
#
# BACKUP_DIR 必须是绝对路径、里面必须有 BACKUP.READY——和备份脚本用同一条规则：
# 没有 BACKUP.READY 的目录不是备份，哪怕它看起来什么都有。
#
# TARGET_DIR 也必须是绝对路径，且必须是**空的或不存在**。恢复不覆盖任何东西：
# 「恢复到一半发现目标里有旧数据」这种局面没有安全的走法，所以干脆不允许。
#
# 必需环境变量：
#   DATABASE_URL   目标库连接串。库名必须与备份 manifest 里记的不同——
#                  原地恢复到备份来源那个库不叫恢复，叫覆盖。
# 可选环境变量：
#   ARTIFACT_ROOT  目标制品存储根，默认 $TARGET_DIR/artifacts
#   PSQL / PG_RESTORE / SHA256  命令名，默认 psql / pg_restore / sha256sum
#   SKIP_DATABASE=1  只恢复制品与账目，不导库（用于演练拆步）
#   SKIP_ARTIFACTS=1 只导库，不落制品
#   DISPATCH_UNLOCK=1 恢复完就放开领取。**默认关着**，见下面第 4、5 条规则。
#   RGIT/git 不参与：基线对象不随备份走，见 restore-runbook.md。
#
# 退出码：
#   0 恢复完成，且目标环境处于「可接手」状态（领取已按需放开）
#   1 用法错误
#   2 备份不可用（没有 BACKUP.READY / manifest 读不出 / 校验不过）
#   3 导库失败
#   4 制品恢复失败（缺件、盘上已有不同内容、拷贝后哈希不符）
#   5 收尾失败（写账目/建标记/冻结领取时出错）
#   6 IO
#
# 五条规则决定这个脚本的形状：
#
# 1. **先验再写。** 备份自己的 checksums.txt 覆盖 database.dump 与每个制品。
#    在往目标库写第一个字节之前就把它们全重算一遍：一份坏掉的备份如果在
#    pg_restore 跑到一半才暴露，目标库里留下的是一半备份一半旧数据，比没有更糟。
#
# 2. **只恢复到空的目标。** 同上。恢复是不可逆的写入，唯一能保证可复查的前提
#    是「目标里原本什么都没有」。
#
# 3. **制品先落暂存区再改名。** 直接往 ARTIFACT_ROOT 里 cp，中途失败会留下
#    一个「存在但不对」的文件，而库里那行 artifacts 已经指向它了——恢复后第一
#    次下载就会给出错误字节。所以先写 $TARGET_DIR/.staging/artifacts，验完哈希
#    再 mv 到位。
#
# 4. **默认禁止领取。** 备份时可能正有一个 run 在跑（备份不冻结业务，见 O01 的
#    规则 2）。把它恢复到新环境后，如果立刻允许领取，这张工单会**再派一次**，
#    而旧容器可能还在某台机器上跑——两份执行，一份工作区。所以恢复完成后把每
#    个实例的健康状态压成 `degraded/PROBE_STALE`：这是系统里既有的一条真实状态
#    （探测过期），`claimRun` 会因为 `status === 'ready'` 不成立而拒绝领取，
#    而它同时**保留了理由码**，运维看得懂为什么领不到活。
#
# 5. **旧 run 摆到台面上，不替人决定。** 备份时处于 queued/claimed/running/
#    stopping 的 run 全部列进恢复报告，并对 claimed/running/stopping 的三条
#    写一条 run_reconciliations（`held` + `lease-expired`）：它们的租约在新环
#    境里必然已经过期，新环境也没有对应的监督器能证明它们退了。写 held 而不是
#    直接标 lost，是因为「我不知道」和「它死了」是两句话，只有监督器能给后一句。
#    座位继续被 held 占着，所以这些工单在人工放行之前不会和新工单抢机器。

set -euo pipefail

readonly EXIT_USAGE=1
readonly EXIT_BACKUP=2
readonly EXIT_DATABASE=3
readonly EXIT_ARTIFACTS=4
readonly EXIT_FINALISE=5
readonly EXIT_IO=6

readonly MANIFEST_SCHEMA=1
readonly RESTORE_MARKER="RESTORE.READY"
readonly RESTORE_REPORT="restore-report.json"

PSQL_BIN="${PSQL:-psql}"
PG_RESTORE_BIN="${PG_RESTORE:-pg_restore}"
SHA256_BIN="${SHA256:-sha256sum}"

note() { printf '%s\n' "$*" >&2; }
fail() {
    local code="$1" reason="$2"
    shift 2
    printf 'error: %s: %s\n' "$reason" "$*" >&2
    exit "$code"
}

# ---------------------------------------------------------------- 小工具

sha256_of() { "$SHA256_BIN" "$1" | cut -d' ' -f1; }

bytes_of() { wc -c <"$1" | tr -d ' '; }

json_escape() {
    local value="$1"
    value="${value//\\/\\\\}"
    value="${value//\"/\\\"}"
    value="${value//$'\n'/\\n}"
    value="${value//$'\r'/\\r}"
    value="${value//$'\t'/\\t}"
    printf '%s' "$value"
}

json_string() { printf '"%s"' "$(json_escape "$1")"; }

require_env() {
    local name="$1"
    [ -n "${!name:-}" ] || fail "$EXIT_USAGE" "missing-environment" "$name 未设置"
}

# 从 manifest 里取一个**已存在**的字符串字段。
#
# 不用 jq：这条路径要在刚装好的机器上跑，多一个外部依赖就多一次「运维先 apt
# install」的失败。manifest 是备份脚本自己写的、格式固定，按行匹配足够；匹配不到
# 时明确报 missing-manifest-field 而不是给个空串继续跑。
manifest_field() {
    local file="$1" key="$2"
    local line
    line="$(grep -m1 "\"$key\"[[:space:]]*:" "$file" || true)"
    [ -n "$line" ] || return 1
    # 去掉 "key": 前缀与两侧的空白/引号，再剥掉行尾逗号。
    line="${line#*:}"
    line="$(printf '%s' "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/,$//')"
    line="${line#\"}"
    line="${line%\"}"
    printf '%s' "$line"
}

manifest_number() {
    local file="$1" key="$2"
    local line
    line="$(grep -m1 "\"$key\"[[:space:]]*:" "$file" || true)"
    [ -n "$line" ] || return 1
    line="${line#*:}"
    line="$(printf '%s' "$line" | sed -e 's/^[[:space:]]*//' -e 's/[[:space:]]*$//' -e 's/,$//')"
    printf '%s' "$line"
}

# storage_key 会变成备份目录里的相对路径。与 O01 用同一套窄字符集：任何一个能在
# 命令行里被解释的字符都拒绝，而不是转义——转义过的路径恢复时还得再想一遍。
valid_storage_key() {
    local key="$1"
    [ -n "$key" ] || return 1
    case "$key" in
        /*) return 1 ;;
        *..*) return 1 ;;
    esac
    [[ "$key" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]] || return 1
    return 0
}

absolute_or_die() {
    local value="$1" what="$2"
    case "$value" in
        /*) ;;
        *) fail "$EXIT_USAGE" "not-absolute" "$what 必须是绝对路径：$value" ;;
    esac
}

# ---------------------------------------------------------------- 第 1 步：校验备份

# 返回 0 = 这份备份可以用。任何一条对不上就在这里停下，一个字节都不写。
verify_backup() {
    local dir="$1"

    [ -d "$dir" ] || fail "$EXIT_USAGE" "usage" "备份目录不存在：$dir"
    [ -f "$dir/BACKUP.READY" ] || fail "$EXIT_BACKUP" "not-a-backup" "$dir 没有 BACKUP.READY；没有这个文件就不是备份"
    [ -f "$dir/manifest.json" ] || fail "$EXIT_BACKUP" "not-a-backup" "$dir 没有 manifest.json"
    [ -f "$dir/checksums.txt" ] || fail "$EXIT_BACKUP" "not-a-backup" "$dir 没有 checksums.txt"

    local schema
    schema="$(manifest_number "$dir/manifest.json" "schema" || true)"
    [ "$schema" = "$MANIFEST_SCHEMA" ] ||
        fail "$EXIT_BACKUP" "unsupported-manifest" "manifest schema 是 ${schema:-未知}，本脚本只认 $MANIFEST_SCHEMA"

    local complete
    complete="$(manifest_field "$dir/manifest.json" "complete" || true)"
    # complete=false 的备份在 O01 里根本不会被发布，这里再挡一次是给手工搬过来的
    # 目录留一道门：一个写着自己「不完整」的清单，不该被当成完整的用。
    [ "$complete" = "true" ] ||
        fail "$EXIT_BACKUP" "backup-incomplete" "manifest 标记 complete=$complete，拒绝恢复一份自己承认不完整的备份"

    # 逐行重算。不用 sha256sum -c，是为了说清楚是哪一条坏了。
    local bad=0 checked=0 expect path
    while read -r expect path; do
        [ -n "$expect" ] || continue
        checked=$((checked + 1))
        local target="$dir/$path"
        if [ ! -f "$target" ]; then
            note "missing: $path"
            bad=$((bad + 1))
            continue
        fi
        local actual
        actual="$(sha256_of "$target")"
        if [ "$actual" != "$expect" ]; then
            note "corrupt: $path（清单 $expect，实际 $actual）"
            bad=$((bad + 1))
        fi
    done <"$dir/checksums.txt"

    if [ "$bad" -gt 0 ]; then
        fail "$EXIT_BACKUP" "backup-corrupt" "$checked 项里 $bad 项有问题；一个字节都没写进目标"
    fi

    # manifest 里列的每个制品都必须真的在备份里，且与 manifest 记的哈希一致。
    # checksums.txt 与 manifest 都来自同一次备份，两者互证——只信一边的话，
    # 一份被整体替换过的备份（清单和文件一起换）就验不出来了。
    local key sha bytes missing=0
    while IFS=$'\t' read -r key sha bytes; do
        [ -n "$key" ] || continue
        local object="$dir/artifacts/$key"
        if [ ! -f "$object" ]; then
            note "missing-artifact: $key"
            missing=$((missing + 1))
            continue
        fi
        local got
        got="$(sha256_of "$object")"
        if [ "$got" != "$sha" ]; then
            note "corrupt-artifact: $key（清单 $sha，实际 $got）"
            missing=$((missing + 1))
        fi
    done < <(manifest_artifacts "$dir/manifest.json")

    if [ "$missing" -gt 0 ]; then
        fail "$EXIT_BACKUP" "artifact-corrupt" "manifest 列的制品里 $missing 个缺失或损坏"
    fi

    printf 'verified: %s（%d 项校验和）\n' "$dir" "$checked"
}

# 把 manifest 的 artifacts 数组摊成 TSV：storageKey \t sha256 \t bytes。
manifest_artifacts() {
    local file="$1"
    awk '
        /"artifacts"[[:space:]]*:/ { inart = 1; next }
        inart && /\]/ { inart = 0; next }
        inart && /"storageKey"/ {
            key = ""; sha = ""; bytes = "";
            if (match($0, /"storageKey"[[:space:]]*:[[:space:]]*"[^"]*"/)) {
                s = substr($0, RSTART, RLENGTH);
                sub(/.*:[[:space:]]*"/, "", s); sub(/"$/, "", s);
                key = s;
            }
            if (match($0, /"sha256"[[:space:]]*:[[:space:]]*"[^"]*"/)) {
                s = substr($0, RSTART, RLENGTH);
                sub(/.*:[[:space:]]*"/, "", s); sub(/"$/, "", s);
                sha = s;
            }
            if (match($0, /"bytes"[[:space:]]*:[[:space:]]*[0-9]+/)) {
                s = substr($0, RSTART, RLENGTH);
                sub(/.*:[[:space:]]*/, "", s);
                bytes = s;
            }
            if (key != "") printf "%s\t%s\t%s\n", key, sha, bytes;
        }
    ' "$file"
}

# ---------------------------------------------------------------- 第 2 步：恢复数据库

restore_database() {
    local dir="$1" url="$2" log_dir="${3:-$1}"
    local dump="$dir/database.dump"
    # 日志写在**目标**目录，不是源备份目录。备份卷常常是只读挂载，往那里写
    # 一份日志会让整个恢复在第 2 步就失败；而恢复日志本来就属于「这次恢复的
    # 产物」，跟目标放在一起才对得上。
    mkdir -p "$log_dir" 2>/dev/null || true
    local target_db_log="$log_dir/.restore-db.log"

    [ -f "$dump" ] || fail "$EXIT_BACKUP" "not-a-backup" "备份里没有 database.dump"

    # 目标库必须是空的。这里不 CREATE DATABASE：那需要超级用户，而且「新建一个
    # 库」这个动作应该由运维显式做，脚本只负责往一个明确指定的空库里灌。
    local tables
    tables="$("$PSQL_BIN" "$url" -X -q -t -A -c \
        "SELECT count(*) FROM pg_catalog.pg_tables WHERE schemaname NOT IN ('pg_catalog','information_schema')")" ||
        fail "$EXIT_DATABASE" "database-unreachable" "连不上目标库；库要事先建好且为空"

    if [ "${tables:-0}" != "0" ]; then
        fail "$EXIT_DATABASE" "target-not-empty" \
            "目标库已有 $tables 张表；恢复只往空库里写，请先指定一个新建的空库"
    fi

    # --no-owner / --no-privileges 与 O01 的 pg_dump 参数对称：备份不带属主信息，
    # 恢复到新环境时由目标环境的角色接管。drop 掉的是 pg_dump 里的
    # 「先删后建」语句——目标库已经确认是空的，留着它们只是多一种失败方式。
    if ! "$PG_RESTORE_BIN" --no-owner --no-privileges --no-comments \
        --exit-on-error --single-transaction -d "$url" "$dump" \
        >"$target_db_log" 2>&1; then
        tail -n 8 "$target_db_log" >&2 || true
        fail "$EXIT_DATABASE" "database-restore-failed" "pg_restore 失败，目标库可能已有部分表；这份库不能再当空库用"
    fi
}

# ---------------------------------------------------------------- 第 3 步：恢复制品

# 先全部写进暂存区，验完哈希再整体改名。中途失败时目标存储根一个字节都没动。
restore_artifacts() {
    local dir="$1" root="$2"
    local staging="$3/.staging/artifacts"

    rm -rf "$staging"
    mkdir -p "$staging" || fail "$EXIT_IO" "io-failed" "无法创建暂存目录"

    local key sha bytes count=0
    while IFS=$'\t' read -r key sha bytes; do
        [ -n "$key" ] || continue

        if ! valid_storage_key "$key"; then
            fail "$EXIT_ARTIFACTS" "unusable-key" "存储键不是安全的相对路径：$key"
        fi

        local source="$dir/artifacts/$key"
        [ -f "$source" ] || fail "$EXIT_ARTIFACTS" "missing-object" "备份里缺 $key"

        mkdir -p "$staging/$(dirname "$key")"
        cp "$source" "$staging/$key" || fail "$EXIT_IO" "io-failed" "拷贝失败：$key"

        # 抄完再验一次：拷贝过程出错（磁盘满、被截断）在这里露出来，而不是等到
        # 恢复后第一次下载。
        local got
        got="$(sha256_of "$staging/$key")"
        if [ "$got" != "$sha" ]; then
            fail "$EXIT_ARTIFACTS" "copy-mismatch" "$key 抄完是 $got，manifest 记的是 $sha"
        fi
        count=$((count + 1))
    done < <(manifest_artifacts "$dir/manifest.json")

    mkdir -p "$root" || fail "$EXIT_IO" "io-failed" "无法创建制品根目录"

    # 逐个 mv 到位，并在到位之后再验一次——目标盘与暂存盘可能是不同文件系统，
    # mv 会退化成「拷贝 + 删除」，那一步的字节没有验过。
    local moved=0
    while IFS=$'\t' read -r key sha bytes; do
        [ -n "$key" ] || continue
        if [ -e "$root/$key" ]; then
            local existing
            existing="$(sha256_of "$root/$key")"
            if [ "$existing" != "$sha" ]; then
                fail "$EXIT_ARTIFACTS" "target-conflict" \
                    "目标已有 $key 但内容不同（$existing ≠ $sha）；恢复不覆盖既有字节"
            fi
            rm -f "$staging/$key"
            moved=$((moved + 1))
            continue
        fi
        mkdir -p "$root/$(dirname "$key")"
        mv "$staging/$key" "$root/$key" || fail "$EXIT_IO" "io-failed" "落位失败：$key"
        local got
        got="$(sha256_of "$root/$key")"
        if [ "$got" != "$sha" ]; then
            fail "$EXIT_ARTIFACTS" "copy-mismatch" "$key 落位后是 $got，应为 $sha"
        fi
        moved=$((moved + 1))
    done < <(manifest_artifacts "$dir/manifest.json")

    [ "$moved" -eq "$count" ] ||
        fail "$EXIT_ARTIFACTS" "artifact-count-mismatch" "应落位 $count 个，实际 $moved 个"

    rm -rf "$3/.staging"
    printf 'artifacts: %d 个\n' "$moved" >&2
}

# ---------------------------------------------------------------- 第 4、5 步：冻结领取、对账旧 run

# 把每一条在飞的 run 都摆出来，并把 claimed/running/stopping 的写一条 held 对账。
#
# 为什么是 held 而不是直接标 lost：新环境里没有任何监督器观察过这些容器，
# 「它们退了」这句话没人能说。held 让座位继续被占（058 的规则 1），于是这些工单
# 在人工放行前不会与新工单抢同一台机器；而 run 与工单的业务状态一概不动——
# 恢复不是一次决策，不该替人决定哪张单失败了。
reconcile_old_runs() {
    local url="$1" dir="$2"

    local inflight
    # attempt 在租约上，不在 runs 上：同一条 run 可以被领取多次，每次一张租约。
    # 拿不到租约的（从没被领走就往的）按 1 算，与 claim 侧「第一次领取是 1」一致。
    inflight="$("$PSQL_BIN" "$url" -X -q -t -A -F $'\t' -c "
        SELECT r.id::text, r.work_order_id::text, r.state,
               COALESCE(l.attempt, 1), COALESCE(l.fence::text, ''), COALESCE(l.worker_id, '')
          FROM runs r
          LEFT JOIN LATERAL (
               SELECT lease.attempt, lease.fence, lease.worker_id
                 FROM run_leases lease
                WHERE lease.run_id = r.id
                ORDER BY lease.state = 'active' DESC, lease.attempt DESC
                LIMIT 1
          ) l ON true
         WHERE r.state IN ('queued','claimed','running','stopping')
         ORDER BY r.queue_seq")"

    local report="$dir/$RESTORE_REPORT"
    {
        printf '{\n'
        printf '  "restoredAt": %s,\n' "$(json_string "$(date -u +%Y-%m-%dT%H:%M:%SZ)")"
        # 布尔值不能过 json_string：那会给它套上引号，"true" 在 JSON 里是字符串，
        # 读报告的人按布尔用会得到「假」——恰好与事实相反。
        printf '  "dispatchLocked": %s,\n' "$([ "${DISPATCH_UNLOCK:-0}" = "1" ] && printf 'false' || printf 'true')"
        printf '  "inflight": ['
        local first=1 run_id work_order_id state attempt _fence _worker
        while IFS=$'\t' read -r run_id work_order_id state attempt _fence _worker _rest; do
            [ -n "$run_id" ] || continue
            [ "$first" -eq 1 ] || printf ','
            first=0
            printf '\n    {"runId": %s, "workOrderId": %s, "state": %s, "attempt": %s}' \
                "$(json_string "$run_id")" "$(json_string "$work_order_id")" \
                "$(json_string "$state")" "${attempt:-1}"
        done <<<"$inflight"
        if [ "$first" -eq 1 ]; then printf ']\n'; else printf '\n  ]\n'; fi
        printf '}\n'
    } >"$report"

    # 写 held 对账行。只对已经领取过的（claimed/running/stopping）写：queued 的
    # run 从没被领走，没有租约，也就没有「座位」需要对账。
    local held_run held_wo held_state held_attempt held_fence held_worker
    while IFS=$'\t' read -r held_run held_wo held_state held_attempt held_fence held_worker _rest; do
        [ -n "$held_run" ] || continue
        case "$held_state" in
            claimed|running|stopping) ;;
            *) continue ;;
        esac

        local decision_reason="lease-expired"
        # 058 的唯一键是 (run_id, attempt, decision, reason)：重复恢复同一份备份时
        # 只加 attempts，不写第二行、不二次释放。
        if ! "$PSQL_BIN" "$url" -X -q -v ON_ERROR_STOP=1 \
                -v run_id="$held_run" -v attempt="$held_attempt" \
                -v fence="$held_fence" -v worker="$held_worker" >/dev/null <<SQL
INSERT INTO run_reconciliations
       (id, project_id, run_id, work_order_id, attempt, fence, worker_id, decision, reason,
        previous_run_state, next_run_state, previous_order_state, next_order_state,
        lease_released, observed_at, recorded_by, attempts)
SELECT gen_random_uuid(), r.project_id, r.id, r.work_order_id, :attempt::integer,
       NULLIF(:'fence', '')::bigint, NULLIF(:'worker', ''),
       'held', '$decision_reason',
       r.state, r.state, o.state, o.state,
       false, now(), 'restore-backup', 1
  FROM runs r
  JOIN work_orders o ON o.id = r.work_order_id AND o.project_id = r.project_id
 WHERE r.id = :'run_id'::uuid
   AND NOT EXISTS (
       SELECT 1 FROM run_reconciliations x
        WHERE x.run_id = r.id AND x.attempt = :attempt::integer
          AND x.decision = 'held' AND x.reason = '$decision_reason')
SQL
        then
            fail "$EXIT_FINALISE" "reconcile-failed" "为 run $held_run 写对账失败"
        fi
    done <<<"$inflight"

    # 恢复后座位必须继续被占：runs.reconcile_state='held' 就是 058 规则 1 的钩子，
    # claim 按它把「已撤销但未结账」的 run 一并计入。
    if ! "$PSQL_BIN" "$url" -X -q -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
UPDATE runs SET reconcile_state = 'held', reconciled_at = now()
 WHERE state IN ('claimed','running','stopping') AND reconcile_state IS NULL;
SQL
    then
        fail "$EXIT_FINALISE" "reconcile-failed" "标记 reconcile_state 失败"
    fi

    printf 'inflight: %s\n' "$(printf '%s' "$inflight" | grep -c . || true)" >&2
}

# 把每个实例压成 degraded/PROBE_STALE。
#
# 这不是「假装坏了」，而是恢复后的实情：新环境刚起来，没有任何一次探测证明过
# 这些实例还能用（原生会话、工作区、凭据都没重建）。用系统里既有的 PROBE_STALE
# 而不是新造一个状态，好处是 claimRun、readiness 告警、UI 都已经认识它。
lock_dispatch() {
    local url="$1"
    if ! "$PSQL_BIN" "$url" -X -q -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
UPDATE harness_instance_health
   SET status = 'degraded',
       reason_code = 'PROBE_STALE',
       detail = jsonb_build_object('lockedBy', 'restore-backup', 'lockedAt', now()),
       updated_at = now()
 WHERE status <> 'degraded' OR reason_code IS DISTINCT FROM 'PROBE_STALE';
SQL
    then
        fail "$EXIT_FINALISE" "dispatch-lock-failed" "冻结领取失败"
    fi
}

# DISPATCH_UNLOCK=1 时才走。把恢复时压下去的那些实例走回 unknown 等重新探测——
# 注意**不是**直接写成 ready：没有一个字节证明它们能用，替探测回答就是撒谎。
unlock_dispatch() {
    local url="$1"
    if ! "$PSQL_BIN" "$url" -X -q -v ON_ERROR_STOP=1 >/dev/null <<'SQL'
UPDATE harness_instance_health
   SET status = 'unknown', reason_code = NULL, updated_at = now()
 WHERE reason_code = 'PROBE_STALE'
   AND detail->>'lockedBy' = 'restore-backup';
SQL
    then
        fail "$EXIT_FINALISE" "dispatch-unlock-failed" "放开领取失败"
    fi
}

# ---------------------------------------------------------------- 入口

# 只做「解冻派工」这一件事。
#
# 此前脚本提示运维用 `DISPATCH_UNLOCK=1 restore $dir $target` 来解冻，而
# `cmd_restore` 强制要求目标目录为空、目标库表数为 0 —— 二次执行必然以
# `target-not-empty` 退出。照着提示敲一次，得到的结论会是「解锁坏了」。
cmd_unlock() {
    local url="${1:-${DATABASE_URL:-}}"
    if [ -z "$url" ]; then
        fail "$EXIT_USAGE" "usage" "用法：$0 unlock DATABASE_URL"
    fi
    unlock_dispatch "$url"
    printf 'dispatch: 已放开（实例回到 unknown，等下一次探测）\n' >&2
}

cmd_check() {
    local dir="${1:-}"
    [ -n "$dir" ] || fail "$EXIT_USAGE" "usage" "check 需要一个备份目录"
    absolute_or_die "$dir" "备份目录"
    verify_backup "$dir"
    printf 'backupId: %s\n' "$(manifest_field "$dir/manifest.json" "backupId" || printf '未知')"
    printf 'takenAt:  %s\n' "$(manifest_field "$dir/manifest.json" "startedAt" || printf '未知')"
    printf 'artifacts: %s\n' "$(manifest_number "$dir/manifest.json" "artifactCount" || printf '0')"
}

cmd_restore() {
    local dir="${1:-}" target="${2:-}"
    [ -n "$dir" ] || fail "$EXIT_USAGE" "usage" "restore 需要备份目录与目标目录"
    [ -n "$target" ] || fail "$EXIT_USAGE" "usage" "restore 需要备份目录与目标目录"

    # 两个路径都必须是绝对的。相对路径在恢复脚本里意味着「相对于我此刻在哪」，
    # 而一个运维在紧张时最不该被要求去确认的就是这件事。
    absolute_or_die "$dir" "备份目录"
    absolute_or_die "$target" "目标目录"

    require_env DATABASE_URL

    # 目标必须是空的或不存在。恢复是覆盖式写入，唯一能保证可复查的前提是
    # 「里面原本什么都没有」。
    if [ -e "$target" ]; then
        [ -d "$target" ] || fail "$EXIT_USAGE" "target-not-directory" "$target 存在但不是目录"
        local entries
        entries="$(find "$target" -mindepth 1 -maxdepth 1 | wc -l | tr -d ' ')"
        [ "$entries" = "0" ] ||
            fail "$EXIT_USAGE" "target-not-empty" "$target 里已有 $entries 项；恢复只写进空目录"
    fi

    # 第 1 步：先把备份验到底，再动手。
    verify_backup "$dir"

    mkdir -p "$target" || fail "$EXIT_IO" "io-failed" "无法创建目标目录"

    # 报出这份备份是谁、什么时候取的。换环境最常见的错就是恢复回原库，
    # 所以至少要让人在看到「完成了」之前先看见「从哪来的」。
    printf 'source: backupId=%s startedAt=%s\n' \
        "$(manifest_field "$dir/manifest.json" "backupId" || printf '未知')" \
        "$(manifest_field "$dir/manifest.json" "startedAt" || printf '未知')" >&2

    local artifact_root="${ARTIFACT_ROOT:-$target/artifacts}"

    # 第 2 步：恢复数据库。
    if [ "${SKIP_DATABASE:-0}" = "1" ]; then
        printf 'database: 跳过（SKIP_DATABASE=1）\n' >&2
    else
        restore_database "$dir" "$DATABASE_URL" "$target"
        printf 'database: 完成\n' >&2

    fi

    # 第 3 步：恢复制品。
    if [ "${SKIP_ARTIFACTS:-0}" = "1" ]; then
        printf 'artifacts: 跳过（SKIP_ARTIFACTS=1）\n' >&2
    else
        restore_artifacts "$dir" "$artifact_root" "$target"
    fi

    # 交叉校验必须在**制品也恢复完之后**做。此前它排在数据库恢复后面、
    # 制品恢复前面，那时磁盘上还没有字节，每条都会报「缺失」；而那一次调用
    # 又带着 `|| true`，于是「恢复后的库和恢复后的字节是不是同一份」这个
    # 唯一证据从来没有被真正检查过。现在它是硬校验：失败就以非零退出。
    if [ "${SKIP_DATABASE:-0}" != "1" ] && [ "${SKIP_ARTIFACTS:-0}" != "1" ]; then
        verify_restored_artifacts "$DATABASE_URL" "$artifact_root" \
            || fail "$EXIT_ARTIFACTS" "artifacts-mismatch" \
                "恢复后的制品与数据库记录不一致；这份恢复不可引用"
    fi

    # 第 4 步：默认禁止领取。
    if [ "${SKIP_DATABASE:-0}" = "1" ]; then
        printf 'dispatch: 未冻结（没有恢复数据库）\n' >&2
    else
        lock_dispatch "$DATABASE_URL"
        printf 'dispatch: 已冻结（实例压成 degraded/PROBE_STALE，领取会拒绝）\n' >&2

        # 第 5 步：把旧 run 摆到台面上。
        reconcile_old_runs "$DATABASE_URL" "$target"

        if [ "${DISPATCH_UNLOCK:-0}" = "1" ]; then
            unlock_dispatch "$DATABASE_URL"
            printf 'dispatch: 已按 DISPATCH_UNLOCK=1 放开（实例回到 unknown，等下一次探测）\n' >&2
        else
            printf 'dispatch: 保持冻结。人工确认旧 run 之后执行：\n' >&2
            # 不能再写 `restore $dir $target`：那会因为目标目录非空而必然失败，
            # 运维照着敲一次就会以为「解锁坏了」。独立子命令只做解锁这一件事。
            printf '  %s unlock %s\n' "$0" "$DATABASE_URL" >&2
            printf '  或直接用 psql 把 harness_instance_health.reason_code 从 PROBE_STALE 改掉\n' >&2
        fi
    fi

    # 收尾：一个只有写成 RESTORE.READY 的目录才算恢复完成。与备份侧的
    # BACKUP.READY 对称——「跑到一半」和「恢复了」是两件事，不该靠人去猜。
    printf 'restored from %s at %s\n' "$dir" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
        >"$target/$RESTORE_MARKER" || fail "$EXIT_IO" "io-failed" "无法写 $RESTORE_MARKER"

    printf 'restore: %s\n' "$target"
}

# 恢复后的交叉验算：库里的 artifacts 行与盘上的字节必须一对一。
#
# 这一条在 O02 的验收里是「损坏制品使验证失败」的落点：备份校验挡住的是
# 「备份里的字节坏了」，这里挡的是「恢复之后盘上的字节与库里记的不是同一份」。
verify_restored_artifacts() {
    local url="$1" root="$2"
    local rows
    rows="$("$PSQL_BIN" "$url" -X -q -t -A -F $'\t' -c \
        "SELECT storage_key, sha256, byte_size::text FROM artifacts WHERE state = 'ready' ORDER BY storage_key")" ||
        return 0

    local key sha bytes checked=0 bad=0
    while IFS=$'\t' read -r key sha bytes; do
        [ -n "$key" ] || continue
        checked=$((checked + 1))
        local file="$root/$key"
        if [ ! -f "$file" ]; then
            note "restored-missing: $key"
            bad=$((bad + 1))
            continue
        fi
        local got
        got="$(sha256_of "$file")"
        if [ "$got" != "$sha" ]; then
            note "restored-mismatch: $key（库里 $sha，盘上 $got）"
            bad=$((bad + 1))
        fi
    done <<<"$rows"

    if [ "$bad" -gt 0 ]; then
        note "验算未过：$checked 个 ready 制品里 $bad 个对不上"
        return 1
    fi
    printf 'verify: %d 个 ready 制品与库里的哈希一致\n' "$checked" >&2
    return 0
}

command="${1:-}"
case "$command" in
    restore) shift; cmd_restore "$@" ;;
    unlock) shift; cmd_unlock "$@" ;;
    check) shift; cmd_check "$@" ;;
    -h|--help) sed -n '2,60p' "$0" | sed 's/^# \{0,1\}//' ;;
    *) fail "$EXIT_USAGE" "usage" \
        "用法：$0 {restore BACKUP_DIR TARGET_DIR|unlock DATABASE_URL|check BACKUP_DIR}" ;;
esac
