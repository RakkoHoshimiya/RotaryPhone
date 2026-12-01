# 备份目录布局（RP-O01）

一份备份就是一个目录。目录里放的东西必须能独立回答三个问题：数据库长什么样、
当时被认定为 ready 的制品字节在哪、这两者凭什么对得上。

```
$BACKUP_ROOT/
├── .freeze.lock/                 # 正在备份时的锁目录（mkdir 原子），结束即删
├── .tmp/
│   └── <backupId>/               # 半成品：缺件、坏哈希、导出失败的都在这里
└── <backupId>/                   # 已发布
    ├── BACKUP.READY              # 空文件。存在 = 这是一份完整备份
    ├── manifest.json             # 水位、清单、外部依赖、凭据责任人、问题
    ├── checksums.txt             # 两列：<sha256>  <相对路径>
    ├── database.dump             # pg_dump --format=custom
    ├── artifacts/
    │   └── <storageKey>          # 与 artifacts.storage_key 一一对应
    ├── .artifacts.tsv            # 快照内制品清单（storage_key, sha256, byte_size）
    ├── .baselines.tsv            # 快照内 Git 基线（repository_id, ref, sha）
    ├── .candidates.tsv           # 快照内已发布候选（id, project_id, package_id, revision, sha256）
    ├── .watermark.json           # 同一快照的服务器版本、快照标识、取水时刻
    ├── .issues.log               # 缺件/坏件的明细（kind, target, detail）
    ├── .session.sql              # 本次实际执行的 psql 脚本，出问题时可复读
    ├── .psql.log / .psql.err     # psql 的原始输出
```

## 三条规则

### 1. 没有 `BACKUP.READY` 的目录不是备份

中途失败、制品缺字节、哈希对不上——这些只会留下 `.tmp/<backupId>` 下的半成品，
绝不会在 `$BACKUP_ROOT/<backupId>` 里放一个「看起来成功」的名字。恢复脚本只认
`BACKUP.READY`，所以「失败不出成功标记」不是靠调用方小心，而是靠恢复方根本不看
别的文件。下一次备份开始时清掉上一次的半成品。

### 2. 制品清单和数据库导出必须来自同一个快照

先列制品、再 `pg_dump`，中间新到达的 ready 制品会进清单却不在 dump 里；反过来
则是 dump 里有行、清单里没字节。两种都会让「按清单恢复」缺东西。所以整段在一个
psql 会话里做：

```
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT pg_try_advisory_lock(7222);          -- 「短时禁止新增备份」
SELECT pg_export_snapshot();                -- 水位标识
\copy (SELECT ... FROM artifacts WHERE state='ready') TO '.artifacts.tsv'
\! pg_dump --snapshot=<snap> ... database.dump
COMMIT;
```

会话持有的 advisory lock（键 `7222`）就是计划里那句「短时禁止新增领取及相关写入」
的落点：它挡住并发备份，也让「冻结水位」这件事有一个可被观察的持有者。仓库内的
领取路径不读这个锁，因此它不阻塞业务，只保证备份不互相踩。

### 3. 新备份成功之前不动旧备份

清理只在 `mv` 发布之后进行，而且至少留两份（`KEEP` 默认 3，`<2` 时按 2 处理并
告警）。只留一份的配置等于把「备份」变成「唯一的副本」，那不是备份。

## manifest.json

```json
{
  "schema": 1,
  "backupId": "20261201T081543Z",
  "startedAt": "...", "completedAt": "...",
  "complete": true,
  "database": { "file": "database.dump", "sha256": "...", "bytes": 264024 },
  "checksums": { "file": "checksums.txt", "sha256": "..." },
  "watermark": {
    "serverVersion": "18.7", "database": "rotaryphone",
    "snapshot": "00000026-00004470-1", "takenAt": "...",
    "readyArtifacts": 2, "readyBytes": 24
  },
  "artifactCount": 2, "copiedArtifacts": 2,
  "artifacts": [ { "storageKey": "p1/r1/aaa.txt", "sha256": "...", "bytes": 12 } ],
  "baselines": [], "signedCandidates": [],
  "externalDependencies": [
    { "name": "postgresql", "role": "database", "recoverable": true },
    { "name": "artifact-store", "role": "artifact-bytes", "root": "/...", "recoverable": true },
    { "name": "git-remotes", "role": "baseline-objects", "recoverable": true }
  ],
  "credentialOwner": "谁负责换回凭据",
  "issues": []
}
```

`issues` 非空即 `complete: false`，此时目录不会发布。`credentialOwner` 来自
`BACKUP_CREDENTIAL_OWNER`，缺省写「未指定」——这一栏空着是事实，不是错误。

## 恢复步骤

1. `create-backup.sh verify <dir>` —— 逐条重算哈希，任何一条不符按 `5` 退出。
2. 读到 `manifest.json` 的 `watermark.snapshot`，确认备份取自哪一时刻。
3. `pg_restore --no-owner --no-privileges -d <新库> <dir>/database.dump`。
4. 按 `artifacts[].storageKey` 把 `dir/artifacts/<storageKey>` 放回受控存储根目录，
   路径与键一一对应，不做改名——键就是 `artifacts.storage_key`。
5. 按 `baselines[]` 到远端 Git 取回基线对象（备份本身不搬 Git 对象，只记引用）。
6. 用 `BACKUP_CREDENTIAL_OWNER` 指名的人重新配置被撤销的凭据。

## 退出码

| 码 | 含义 |
| --- | --- |
| 0 | 成功 |
| 1 | 用法或环境变量错误（`missing-environment`、`invalid-backup-id`、`usage`） |
| 2 | 已有备份在跑（`backup-in-progress`），进程锁或数据库 advisory 锁 |
| 3 | 数据库导出失败（`database-export-failed`） |
| 4 | 备份不完整：制品缺字节或哈希不符（`backup-incomplete`），不发布 |
| 5 | 校验发现坏项（`backup-corrupt` / `not-a-backup`） |
| 6 | 本地 IO 问题（`io-failed`、`backup-exists`） |

## 触发时机（与 RP-O05 的分工）

本脚本只回答「怎么做一次正确的备份」。什么时候做——每日、发布前、还是迁移前——
由 RP-O05 的定时任务决定。真实存储介质与凭据由运维提供：`BACKUP_ROOT` 应当是一块
与本机数据盘不同的卷，`DATABASE_URL` 应当是只读或至少可导出权限的连接串。
