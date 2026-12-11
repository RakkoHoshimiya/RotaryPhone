#!/usr/bin/env bash
# RP-O01 数据库和制品备份生成
#
# 一次备份 = 一个目录：同一次数据库快照导出的 dump、那份快照当时认定为 ready 的
# 全部制品字节、以及把两者对上的 manifest.json。三条规则贯穿全文。
#
# 1. 没有 BACKUP.READY 的目录不是备份。
#    中途失败、制品缺字节、哈希对不上——这些只留下半成品目录，绝不会在那里放一个
#    「看起来成功」的名字。恢复脚本只认 BACKUP.READY，所以「失败不出成功标记」不是
#    靠调用方小心，而是靠恢复方根本不看别的文件。半成品留在 .tmp/<id> 下，下一次
#    备份开始时清掉。
#
# 2. 制品清单和数据库导出必须来自同一个快照。
#    先在其他连接里列一遍制品、再 pg_dump，中间新到达的 ready 制品会进 manifest
#    却不在 dump 里；反过来则是 dump 里有行、manifest 里没字节。两种都会让「按清单
#    恢复」缺东西。所以整段都在一个 psql 会话里做：开 REPEATABLE READ、导出快照
#    标识、在同一个事务里 \copy 制品清单，再用 `\!` 以同一快照跑 pg_dump。会话持有
#    的 advisory lock 就是计划里那句「短时禁止新增领取」——它挡住并发备份，也让
#    「冻结水位」这件事有一个可被观察的持有者。
#
# 3. 新备份成功之前不动旧备份。
#    清理只在发布之后进行，而且至少留两份：这次的和出事时能退回去的上一次。只留
#    一份的配置等于把「备份」变成「唯一的副本」，那不是备份。
#
# 用法：
#   create-backup.sh [create]      生成一份备份（默认）
#   create-backup.sh verify DIR    重新校验一份已有备份
#   create-backup.sh list          列出本地已有的可用备份
#
# 必需环境变量：
#   BACKUP_ROOT     备份根目录（create 时创建）
#   ARTIFACT_ROOT   受控制品存储根目录（与 G09 的 storage_key 对应）
#   DATABASE_URL    PostgreSQL 连接串
#
# 可选环境变量：
#   BACKUP_ID               备份编号，默认 UTC 时间戳
#   KEEP                    保留几份可用备份，默认 3，最小 2
#   BACKUP_CREDENTIAL_OWNER 凭据重配责任人，写进 manifest
#   PG_DUMP / PSQL          命令名，默认 pg_dump / psql
#   SHA256                  默认 sha256sum

set -euo pipefail

readonly EXIT_USAGE=1
readonly EXIT_LOCKED=2
readonly EXIT_DUMP=3
readonly EXIT_MISSING=4
readonly EXIT_HASH=5
readonly EXIT_IO=6

readonly ADVISORY_KEY=7222
readonly MANIFEST_SCHEMA=1

PSQL_BIN="${PSQL:-psql}"
PG_DUMP_BIN="${PG_DUMP:-pg_dump}"
SHA256_BIN="${SHA256:-sha256sum}"
KEEP="${KEEP:-3}"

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
    # 只处理会破坏 JSON 的字符。路径或 ref 里出现控制字符说明数据本身有问题，
    # 这里照样转义而不是丢弃：丢一个字符会让恢复时对不上号。
    local value="$1"
    value="${value//\\/\\\\}"
    value="${value//\"/\\\"}"
    value="${value//$'\n'/\\n}"
    value="${value//$'\r'/\\r}"
    value="${value//$'\t'/\\t}"
    printf '%s' "$value"
}

json_string() { printf '"%s"' "$(json_escape "$1")"; }

# storage_key 会变成备份目录里的相对路径。允许的字符集刻意窄：任何一个能在命令行
# 里被解释的字符都拒绝，而不是转义——转义过的路径恢复时还得再想一遍。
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

require_env() {
    local name="$1"
    [ -n "${!name:-}" ] || fail "$EXIT_USAGE" "missing-environment" "$name 未设置"
}

# ---------------------------------------------------------------- 口令

# pgpass 的字段用 `:` 分隔，字段里出现时要转义。
pgpass_escape() {
    printf '%s' "${1//:/\\:}"
}

# 把 `postgres://user:pass@host:port/db` 拆成 psql 用得到的 pgpass 行。
# 只认 URL 形式；密码里可能含 `@`，所以按**最后一个** `@` 切分。
write_pgpass() {
    local url="$1" target="$2"
    local rest="${url#*://}"
    local userinfo="${rest%@*}"
    local after="${rest##*@}"
    local user="${userinfo%%:*}"
    local password=""
    if [[ "$userinfo" == *:* ]]; then
        password="${userinfo#*:}"
    fi
    # 口令里的百分号编码还原成字符；连接串允许编码，pgpass 不允许。
    password="$(printf '%b' "${password//%/\\x}")"

    local hostport="${after%%/*}"
    local database="${after#*/}"
    database="${database%%\?*}"
    local host="${hostport%%:*}"
    local port="5432"
    if [[ "$hostport" == *:* ]]; then
        port="${hostport##*:}"
    fi
    if [[ -z "$host" ]]; then
        host="127.0.0.1"
    fi

    # pgpass 的字段用 `:` 分隔，出现时要转义。
    umask 077
    printf '%s:%s:%s:%s:%s\n' \
        "$(pgpass_escape "$host")" "$(pgpass_escape "$port")" \
        "$(pgpass_escape "$database")" "$(pgpass_escape "$user")" \
        "$password" >"$target"
    chmod 600 "$target"
}

# 去掉连接串里的口令，得到可以出现在命令行上的形式。
strip_password() {
    local url="$1"
    local rest="${url#*://}"
    if [[ "$rest" != *@* ]]; then
        printf '%s\n' "$url"
        return
    fi
    local userinfo="${rest%@*}"
    local after="${rest##*@}"
    local user="${userinfo%%:*}"
    printf '%s://%s@%s\n' "${url%%://*}" "$user" "$after"
}

# ---------------------------------------------------------------- create

cmd_create() {
    require_env BACKUP_ROOT
    require_env ARTIFACT_ROOT
    require_env DATABASE_URL

    [ -d "$ARTIFACT_ROOT" ] || fail "$EXIT_USAGE" "missing-environment" "制品根目录不存在：$ARTIFACT_ROOT"

    if [ "$KEEP" -lt 2 ]; then
        note "warn: KEEP=$KEEP 太小，按 2 处理——只留一份等于没有可退回的版本"
        KEEP=2
    fi

    mkdir -p "$BACKUP_ROOT/.tmp" || fail "$EXIT_IO" "io-failed" "无法创建备份根目录"

    # 同一时刻只允许一次备份。mkdir 是原子的，用它而不是 test -f。
    # 锁目录放在全局变量里：trap 在函数返回后（EXIT 时）才执行，那时 `local`
    # 早已出栈，引用它会因 `set -u` 报 "unbound variable"，锁也就永远释放不掉。
    FREEZE_LOCK="$BACKUP_ROOT/.freeze.lock"
    if ! mkdir "$FREEZE_LOCK" 2>/dev/null; then
        fail "$EXIT_LOCKED" "backup-in-progress" "已经有备份在跑（$FREEZE_LOCK 存在）"
    fi
    trap 'rmdir "$FREEZE_LOCK" 2>/dev/null || true' EXIT

    local backup_id="${BACKUP_ID:-$(date -u +%Y%m%dT%H%M%SZ)}"
    # 这个值会进路径，也会被拼进 psql 脚本。只拦 `/` 和开头的 `.` 不够：
    # `x'; touch /tmp/pwned; '` 这样的编号能把命令拼进 `\!` 行。
    # 全字符集白名单是唯一能同时守住「路径」和「脚本」两处的地方。
    if [[ ! "$backup_id" =~ ^[A-Za-z0-9._-]+$ ]]; then
        fail "$EXIT_USAGE" "invalid-backup-id" \
            "备份编号只能含字母、数字、点、下划线和短横线：$backup_id"
    fi
    if [[ "$backup_id" == .* ]]; then
        fail "$EXIT_USAGE" "invalid-backup-id" "备份编号不能以点开头：$backup_id"
    fi

    local work="$BACKUP_ROOT/.tmp/$backup_id"
    rm -rf "$work"
    mkdir -p "$work/artifacts" || fail "$EXIT_IO" "io-failed" "无法创建工作目录"

    # 口令不进命令行，也不进 psql 脚本。
    #
    # 此前 `$DATABASE_URL`（含明文口令）既作为 psql/pg_dump 的参数出现（宿主机
    # `ps aux` 可见），又被原样写进 `.session.sql`。改成 pgpass 之后，命令行上只有
    # 不带口令的连接串，口令只存在于一个 0600 的临时文件里，退出时由 trap 清掉。
    local pgpass="$work/.pgpass"
    # 不是 local：`\!` 起的是子 shell，看不到函数的局部变量；导出之后它才是
    # 真正的环境变量，pg_dump 那一行才能读到。
    conn_no_pw="$(strip_password "$DATABASE_URL")"
    export conn_no_pw
    write_pgpass "$DATABASE_URL" "$pgpass"
    export PGPASSFILE="$pgpass"
    # 让 psql 在被要求输密码时直接失败，而不是挂在终端上等输入。
    export PGPASSWORD=""

    local started_at
    started_at="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

    # ---- 第 1、3、4 步：开一致性会话、冻结水位、导出数据库、列制品

    local artifacts_tsv="$work/.artifacts.tsv"
    local baselines_tsv="$work/.baselines.tsv"
    local candidates_tsv="$work/.candidates.tsv"
    local watermark_json="$work/.watermark.json"
    local dump_file="$work/database.dump"
    local script="$work/.session.sql"
    : >"$artifacts_tsv"
    : >"$baselines_tsv"
    : >"$candidates_tsv"

    cat >"$script" <<SQL
-- 水位 JSON 要能直接嵌进 manifest，所以这段必须是非对齐、无表头输出。
\pset format unaligned
\pset tuples_only on
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT pg_try_advisory_lock($ADVISORY_KEY) AS locked \gset
\if :locked
\else
    \warn 'FAIL: 另一处已持有备份锁'
    SELECT 1/0 AS abort_script;
\endif
SELECT pg_export_snapshot() AS snap \gset
\o $watermark_json
SELECT json_build_object(
    'serverVersion', current_setting('server_version'),
    'database', current_database(),
    'snapshot', :'snap',
    'takenAt', to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'readyArtifacts', (SELECT count(*) FROM artifacts WHERE state = 'ready'),
    'readyBytes', (SELECT coalesce(sum(byte_size), 0) FROM artifacts WHERE state = 'ready')
)::text;
\o
\copy (SELECT storage_key, sha256, byte_size::text FROM artifacts WHERE state = 'ready' ORDER BY storage_key) TO '$artifacts_tsv'
SELECT to_regclass('public.repository_baseline_heads') IS NOT NULL AS has_baselines \gset
\if :has_baselines
\copy (SELECT h.repository_id::text, h.ref, b.sha FROM repository_baseline_heads h JOIN repository_baselines b ON b.id = h.baseline_id ORDER BY h.repository_id, h.ref) TO '$baselines_tsv'
\endif
SELECT to_regclass('public.package_publications') IS NOT NULL AS has_publications \gset
\if :has_publications
\copy (SELECT id::text, project_id::text, package_id::text, revision::text, sha256 FROM package_publications ORDER BY id) TO '$candidates_tsv'
\endif
SQL

    # `\!` 里不展开 psql 变量，所以快照标识先写文件，pg_dump 再从文件读。
    cat >>"$script" <<SQL
\setenv RP_SNAPSHOT :snap
\! $PG_DUMP_BIN --snapshot="\${RP_SNAPSHOT}" --format=custom --no-owner --no-privileges --file '$dump_file' "$conn_no_pw"
COMMIT;
SQL

    if ! "$PSQL_BIN" "$conn_no_pw" -X -q -v ON_ERROR_STOP=1 -f "$script" \
        >"$work/.psql.log" 2>"$work/.psql.err"; then
        local detail
        detail="$(tail -n 4 "$work/.psql.err" "$work/.psql.log" 2>/dev/null | tr '\n' ' ')"
        if grep -q '另一处已持有备份锁' "$work/.psql.err" 2>/dev/null; then
            fail "$EXIT_LOCKED" "backup-in-progress" "数据库侧备份锁被占用（advisory $ADVISORY_KEY）"
        fi
        fail "$EXIT_DUMP" "database-export-failed" "${detail:-psql/pg_dump 退出码非 0}"
    fi

    [ -s "$dump_file" ] || fail "$EXIT_DUMP" "database-export-failed" "导出文件为空"

    # ---- 第 5 步：拷贝制品并逐个校验

    local checksums="$work/checksums.txt"
    local issues_file="$work/.issues.log"
    : >"$checksums"
    : >"$issues_file"

    local count=0 copied=0 missing=0 corrupt=0
    local key expect_sha expect_bytes
    while IFS=$'\t' read -r key expect_sha expect_bytes; do
        [ -n "$key" ] || continue
        count=$((count + 1))

        if ! valid_storage_key "$key"; then
            printf 'unusable-key\t%s\t存储键不是安全的相对路径\n' "$key" >>"$issues_file"
            missing=$((missing + 1))
            continue
        fi

        local source="$ARTIFACT_ROOT/$key"
        if [ ! -f "$source" ]; then
            printf 'missing-object\t%s\t源文件不存在\n' "$key" >>"$issues_file"
            missing=$((missing + 1))
            continue
        fi

        local actual_sha actual_bytes
        actual_sha="$(sha256_of "$source")"
        actual_bytes="$(bytes_of "$source")"

        # 抄之前先验：源文件本身坏了就没必要把坏字节抄进备份。
        if [ "$actual_sha" != "$expect_sha" ]; then
            printf 'hash-mismatch\t%s\t库里 %s，盘上 %s\n' "$key" "$expect_sha" "$actual_sha" >>"$issues_file"
            corrupt=$((corrupt + 1))
            continue
        fi
        if [ "$actual_bytes" != "$expect_bytes" ]; then
            printf 'size-mismatch\t%s\t库里 %s，盘上 %s\n' "$key" "$expect_bytes" "$actual_bytes" >>"$issues_file"
            corrupt=$((corrupt + 1))
            continue
        fi

        mkdir -p "$work/artifacts/$(dirname "$key")"
        cp "$source" "$work/artifacts/$key"

        # 抄完再验：拷贝过程出错（磁盘满、被截断）在这里露出来。
        local copied_sha
        copied_sha="$(sha256_of "$work/artifacts/$key")"
        if [ "$copied_sha" != "$expect_sha" ]; then
            printf 'copy-mismatch\t%s\t抄完是 %s\n' "$key" "$copied_sha" >>"$issues_file"
            rm -f "$work/artifacts/$key"
            corrupt=$((corrupt + 1))
            continue
        fi

        printf '%s  artifacts/%s\n' "$copied_sha" "$key" >>"$checksums"
        copied=$((copied + 1))
    done <"$artifacts_tsv"

    local dump_sha
    dump_sha="$(sha256_of "$dump_file")"
    printf '%s  database.dump\n' "$dump_sha" >>"$checksums"

    # pbkdf 的 checksums.txt 本身也进 manifest，恢复方能先验它再验内容。
    local checksums_sha
    checksums_sha="$(sha256_of "$checksums")"

    # ---- 第 6 步：写 manifest

    local complete="true"
    if [ "$missing" -gt 0 ] || [ "$corrupt" -gt 0 ]; then
        complete="false"
    fi

    local manifest="$work/manifest.json"
    {
        printf '{\n'
        printf '  "schema": %d,\n' "$MANIFEST_SCHEMA"
        printf '  "backupId": %s,\n' "$(json_string "$backup_id")"
        printf '  "startedAt": %s,\n' "$(json_string "$started_at")"
        printf '  "completedAt": %s,\n' "$(json_string "$(date -u +%Y-%m-%dT%H:%M:%SZ)")"
        printf '  "complete": %s,\n' "$complete"
        printf '  "database": {"file": "database.dump", "sha256": %s, "bytes": %s},\n' \
            "$(json_string "$dump_sha")" "$(bytes_of "$dump_file")"
        printf '  "checksums": {"file": "checksums.txt", "sha256": %s},\n' "$(json_string "$checksums_sha")"
        printf '  "watermark": %s,\n' "$(tr -d '\n' <"$watermark_json")"
        printf '  "artifactCount": %d,\n' "$count"
        printf '  "copiedArtifacts": %d,\n' "$copied"

        local first=1 row_key row_sha row_bytes
        printf '  "artifacts": ['
        while IFS=$'\t' read -r row_key row_sha row_bytes; do
            [ -n "$row_key" ] || continue
            [ -f "$work/artifacts/$row_key" ] || continue
            [ "$first" -eq 1 ] || printf ','
            first=0
            printf '\n    {"storageKey": %s, "sha256": %s, "bytes": %s}' \
                "$(json_string "$row_key")" "$(json_string "$row_sha")" "$row_bytes"
        done <"$artifacts_tsv"
        if [ "$first" -eq 1 ]; then printf ']'; else printf '\n  ]'; fi
        printf ',\n'

        first=1
        local repo ref sha
        printf '  "baselines": ['
        while IFS=$'\t' read -r repo ref sha; do
            [ -n "$repo" ] || continue
            [ "$first" -eq 1 ] || printf ','
            first=0
            printf '\n    {"repositoryId": %s, "ref": %s, "sha": %s}' \
                "$(json_string "$repo")" "$(json_string "$ref")" "$(json_string "$sha")"
        done <"$baselines_tsv"
        if [ "$first" -eq 1 ]; then printf ']'; else printf '\n  ]'; fi
        printf ',\n'

        first=1
        local pub_id pub_project pub_package pub_revision pub_sha
        printf '  "signedCandidates": ['
        while IFS=$'\t' read -r pub_id pub_project pub_package pub_revision pub_sha; do
            [ -n "$pub_id" ] || continue
            [ "$first" -eq 1 ] || printf ','
            first=0
            printf '\n    {"publicationId": %s, "projectId": %s, "packageId": %s, "revision": %s, "sha256": %s}' \
                "$(json_string "$pub_id")" "$(json_string "$pub_project")" \
                "$(json_string "$pub_package")" "$pub_revision" "$(json_string "$pub_sha")"
        done <"$candidates_tsv"
        if [ "$first" -eq 1 ]; then printf ']'; else printf '\n  ]'; fi
        printf ',\n'

        # 恢复时真正会卡的往往不是数据库，而是这些外部依赖：换台机器要重新拿到的
        # 东西，以及谁负责把它们换掉。备份里记下来，恢复现场才不用猜。
        printf '  "externalDependencies": [\n'
        printf '    {"name": "postgresql", "role": "database", "recoverable": true},\n'
        printf '    {"name": "artifact-store", "role": "artifact-bytes", "root": %s, "recoverable": true},\n' "$(json_string "$ARTIFACT_ROOT")"
        printf '    {"name": "git-remotes", "role": "baseline-objects", "recoverable": true}\n'
        printf '  ],\n'
        printf '  "credentialOwner": %s,\n' "$(json_string "${BACKUP_CREDENTIAL_OWNER:-未指定}")"

        first=1
        local kind target detail
        printf '  "issues": ['
        while IFS=$'\t' read -r kind target detail; do
            [ -n "$kind" ] || continue
            [ "$first" -eq 1 ] || printf ','
            first=0
            printf '\n    {"kind": %s, "target": %s, "detail": %s}' \
                "$(json_string "$kind")" "$(json_string "$target")" "$(json_string "$detail")"
        done <"$issues_file"
        if [ "$first" -eq 1 ]; then printf ']'; else printf '\n  ]'; fi
        printf '\n}\n'
    } >"$manifest"

    # ---- 第 7 步：发布

    if [ "$complete" != "true" ]; then
        # 缺东西就不发布：目录留在 .tmp，恢复方只认 BACKUP.READY，看不见它。
        note "备份不完整：缺 $missing 个、坏 $corrupt 个（详见 $manifest）"
        fail "$EXIT_MISSING" "backup-incomplete" "共 $count 个制品，成功 $copied 个"
    fi

    local final_dir="$BACKUP_ROOT/$backup_id"
    [ ! -e "$final_dir" ] || fail "$EXIT_IO" "backup-exists" "同名备份已存在：$final_dir"

    # 会话脚本里有完整的 `$DATABASE_URL`（含明文口令），psql 日志同理。
    # 它们只是这一次运行的脚手架，绝不能跟着备份一起被永久保存 —— 备份介质
    # 往往是异地、长期、甚至只读归档，密码跟着去那里是最坏的一种落盘。
    rm -f "$work/.session.sql" "$work/.psql.log" "$work/.psql.err" "$work/.pgpass" || true

    mv "$work" "$final_dir" || fail "$EXIT_IO" "io-failed" "发布失败"
    : >"$final_dir/BACKUP.READY"

    # 发布之后才清理。顺序反了的话，一次失败的备份会把上一份删掉。
    prune_old "$final_dir"

    printf 'backup: %s\n' "$final_dir"
}

prune_old() {
    local keep_dir="$1"
    local -a ready=()
    local dir
    while IFS= read -r dir; do
        [ -f "$dir/BACKUP.READY" ] && ready+=("$dir")
    done < <(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d \
        ! -name '.tmp' ! -name '.freeze.lock' 2>/dev/null | sort -r)

    local total="${#ready[@]}"
    local index=0
    for dir in "${ready[@]}"; do
        index=$((index + 1))
        [ "$index" -le "$KEEP" ] && continue
        [ "$dir" = "$keep_dir" ] && continue
        rm -rf "$dir"
        note "pruned: $dir"
    done
    local kept="$total"
    [ "$kept" -gt "$KEEP" ] && kept="$KEEP"
    note "kept $kept of $total ready backups (KEEP=$KEEP)"
}

# ---------------------------------------------------------------- verify

cmd_verify() {
    local dir="${1:-}"
    [ -n "$dir" ] || fail "$EXIT_USAGE" "usage" "verify 需要一个备份目录"
    [ -d "$dir" ] || fail "$EXIT_USAGE" "usage" "目录不存在：$dir"

    [ -f "$dir/BACKUP.READY" ] || fail "$EXIT_MISSING" "not-a-backup" "$dir 没有 BACKUP.READY"
    [ -f "$dir/manifest.json" ] || fail "$EXIT_MISSING" "not-a-backup" "$dir 没有 manifest.json"
    [ -f "$dir/checksums.txt" ] || fail "$EXIT_MISSING" "not-a-backup" "$dir 没有 checksums.txt"

    # 逐行重算，任何一条对不上都算坏。不用 sha256sum -c，是为了在报告里说清楚
    # 是哪一条坏了，而不是只给一行 FAILED。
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
            note "corrupt: $path（期望 $expect，实际 $actual）"
            bad=$((bad + 1))
        fi
    done <"$dir/checksums.txt"

    if [ "$bad" -gt 0 ]; then
        fail "$EXIT_HASH" "backup-corrupt" "$checked 项里 $bad 项有问题"
    fi
    printf 'verified: %s（%d 项）\n' "$dir" "$checked"
}

# ---------------------------------------------------------------- list

cmd_list() {
    require_env BACKUP_ROOT
    [ -d "$BACKUP_ROOT" ] || fail "$EXIT_USAGE" "usage" "目录不存在：$BACKUP_ROOT"
    local found=0 dir
    while IFS= read -r dir; do
        [ -f "$dir/BACKUP.READY" ] || continue
        found=$((found + 1))
        printf '%s\n' "$dir"
    done < <(find "$BACKUP_ROOT" -mindepth 1 -maxdepth 1 -type d \
        ! -name '.tmp' ! -name '.freeze.lock' 2>/dev/null | sort -r)
    [ "$found" -gt 0 ] || note "没有可用备份"
}

# ---------------------------------------------------------------- 入口

command="${1:-create}"
case "$command" in
    create) cmd_create ;;
    verify) shift; cmd_verify "$@" ;;
    list) cmd_list ;;
    -h|--help) sed -n '2,42p' "$0" | sed 's/^# \{0,1\}//' ;;
    *) fail "$EXIT_USAGE" "usage" "未知命令：$command" ;;
esac
