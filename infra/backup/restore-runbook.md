# 新环境恢复手册（RP-O02）

这份手册回答一个问题：**手上有一份 RP-O01 产出的备份，怎么把它变成一个能接手
工作的环境，以及凭什么说它能接手。**

恢复不是「把文件拷回去」。一次恢复要同时成立四件事：

1. 备份本身是完整的（字节与清单互相验得上）；
2. 数据库与制品字节落在一个**干净的**目标环境里，且彼此仍然对得上；
3. 备份时还在跑的 run 不会被新环境**再派一次**；
4. 谁来接手、接完还差什么，都写在纸面上。

第 3、4 条是这一单和「拷文件」的分界线，也是最容易在演练时被跳过的地方。

---

## 0. 先搞清楚这份备份是什么

```bash
infra/backup/create-backup.sh list
infra/backup/restore-backup.sh check "$BACKUP_ROOT/<backupId>"
```

`check` 只读不写：验证 `BACKUP.READY`、`manifest.json` 结构、`complete` 标志，
重算 `checksums.txt` 里每一行，并把 `manifest.artifacts` 与 `artifacts/<storageKey>`
两侧互证。它输出备份的 `backupId`、`startedAt`、制品数、库文件哈希。

**只信 `BACKUP.READY`。** 没有这个文件的目录不是备份，哪怕它看起来什么都有——
半成品只会留在 `.tmp/<backupId>`。

`check` 不通过就不要往下走。一份坏掉的备份如果在 `pg_restore` 跑到一半才暴露，
目标库里留下的是一半备份一半旧数据，比没有更糟。

## 1. 目标环境的四条硬要求

| 要求 | 为什么 |
| --- | --- |
| **独立数据库**，库名与备份来源不同 | 原地恢复到来源库不叫恢复，叫覆盖 |
| 目标库**没有任何用户表** | 恢复是覆盖式写入，唯一能保证可复查的前提是「原本什么都没有」 |
| 目标目录是**绝对路径**且**空或不存在** | 同上；脚本拒绝 `target-not-empty` |
| 制品存储根**独立于**源环境的存储根 | 否则恢复会把字节写回源目录，而你以为它成功了 |

表与目录的检查在脚本里是硬门（`target-not-empty` 退出码 1 / 3），不是提示。

## 2. 执行恢复

```bash
export DATABASE_URL='postgres://user:pass@new-host:5432/rotaryphone_restored'
export ARTIFACT_ROOT='/srv/rotaryphone/artifacts'      # 可省略，默认 $TARGET_DIR/artifacts

infra/backup/restore-backup.sh restore /srv/backups/20261202T013000Z /srv/restore/20261202
```

脚本按四步走，每一步失败都停在那里，不会带着半成品继续：

1. **验备份到底**（`check` 的全部检查）。失败 → 退出码 2，目标目录一个字节都没动。
2. **导库**：`pg_restore --no-owner --no-privileges --no-comments --exit-on-error
   --single-transaction`。导之前先数 `pg_catalog.pg_tables` 里非系统表，非 0 就拒。
   失败 → 退出码 3，**这份库不能再当空库用**，换一个新建的空库重来。
3. **落制品**：先全部写进 `$TARGET_DIR/.staging/artifacts`，逐个把 `sha256`
   与 manifest 比对；全对之后再逐个 `mv` 到位，**到位后再验一次**（目标盘与暂存盘
   可能不是同一个文件系统，`mv` 会退化成「拷贝 + 删除」，那一步的字节没人验过）。
   目标已有同名不同内容 → `target-conflict`，不覆盖。
4. **冻结领取 + 对账旧 run**（见第 3 节）。

跑完会留下两个标记，和备份侧的 `BACKUP.READY` 对称：

- `$TARGET_DIR/RESTORE.READY` —— 存在 = 这次恢复跑完了；
- `$TARGET_DIR/restore-report.json` —— 恢复点、是否冻结领取、在飞 run 清单。

**跑到一半的目录不是恢复完的目录。** 下游任何自动流程都应先看 `RESTORE.READY`。

## 3. 恢复后默认停派：这是规则，不是保守

备份不冻结业务（O01 规则 2 的必然结果）：备份完成的那一刻，完全可能有一条 run
正在跑。把它恢复到新环境后，如果立刻允许领取，这张工单会**再派一次**，而旧容器
可能还在某台机器上活着——两份执行、一份工作区，最后两份结单争同一个工单版本。

所以恢复完成后，每个 `harness_instance_health` 都被压成
`status='degraded', reason_code='PROBE_STALE'`：

- `claimRun` 只认 `status === 'ready'`，于是领取全部被拒；
- 但理由码留着，运维打开就看得懂「为什么领不到活」，不用翻日志；
- 用的是系统里**既有**的状态，不是恢复脚本新造的——`readiness` 告警、UI、
  对账都已经认识它，不需要为恢复场景加分支。

同时，备份时处于 `claimed/running/stopping` 的 run 会被写一条 **held 对账**
（`run_reconciliations.decision='held'`, `reason='lease-expired'`,
`lease_released=false`），并把 `runs.reconcile_state` 设成 `'held'`：

- **held 而不是 lost**：新环境里没有任何监督器观察过那些容器，「它们退了」这句话
  没人能说。标 lost 等于替一个没人看见的事件作证。
- **座位继续被占**：`occupiedSlots` = 活动租约数 + held 且无活动租约的 run 数，
  于是这些工单在人工放行前不会和别人抢同一台机器。
- **业务状态一概不动**：`runs.state` 与工单状态原样保留。恢复不是一次决策，
  不该替人决定哪张单失败了。

### 放行清单

按顺序做完，再解除冻结：

1. 到**旧环境**确认那些容器真的不在了（`docker ps -a`、宿主 `ps`）；
2. 对每一条 held 的 run，按 `RP-Q06` 的对账接口报一条**有证据的**结论
   （`reportReconciled`，source 必须是 `native-oci-exit` 或 `supervisor-observed`）；
   这一步会释放座位并把 run 推成 `lost`，工单进 `blocked`，由人决定重试还是放弃；
3. 重新登记/探测新环境的执行实例，让 `harness_instance_health` 重新变成
   `ready`（`recordHealth` + `probe`），而不是手工改库；
4. 最后才 `DISPATCH_UNLOCK=1` 重跑一次收尾（或等价地逐条改实例健康状态）。

`DISPATCH_UNLOCK=1` 只把实例推回 `status='unknown'`——**绝不写成 `ready`**。
没有任何一次探测证明过它们现在能用，写成 ready 就是替探测回答。

## 4. RPO / RTO 怎么记

恢复报告与备份清单上的三个时刻就够算，不需要额外埋点：

| 量 | 从哪来 | 说明 |
| --- | --- | --- |
| 恢复点 | `manifest.json.completedAt` | 备份完成时刻，数据到此为止 |
| 恢复完成 | `restore-report.json.restoredAt` | 恢复到可用状态的时刻 |
| RPO | `restoredAt − completedAt` 的**数据年龄** | 实际上是「上次备份到现在」，用 `now − completedAt` |
| RTO | `restoredAt − 开始恢复的时刻` | 人工计时；脚本自身耗时见 psql/pg_restore 日志 |

一次实测（`alpine` 之外的常规体量，见 `docs/verification/` 同批记录）：
39 份迁移的库 + 1 个制品，`restore` 全程 **≈1.0 s**（含校验、导库、落制品、
冻结、对账）。真实体量下按 `pg_restore` 的字节速率外推，并把制品拷贝的 IO 单独计。

**RPO 由备份频率决定，不由恢复脚本决定。** 手册里能承诺的只是「恢复点就是
`completedAt` 那一刻，且它可被独立验证」。

## 5. 外部依赖：备份带不走的东西

`manifest.json.externalDependencies` 逐条列了它们，`recoverable` 标明能否随备份重建：

| 依赖 | 随备份？ | 恢复责任 |
| --- | --- | --- |
| PostgreSQL | ✅ `database.dump` | 本脚本 |
| 制品存储 | ✅ `artifacts/<storageKey>` | 本脚本（逐字节验哈希） |
| **外部 Git 远端** | ❌ | 由 `signedCandidates` + `baselines` 指向；远端仓库本身必须另有备份。候选对象的**字节**随制品（bundle）走，**引用**不随备份走 |
| **身份提供方** | ❌ | 成员 id 是外部主体标识；新环境要重新绑定同一 issuer/audience，否则签署记录仍可读但没人能再签 |
| **执行实例与凭据** | ❌ | 实例目录是机级资源；凭据只存引用（`credentialRef`），新环境要按清单重新注入 |

### 剩余差距（必须在恢复演练单里写清楚，不能默认「恢复了就没问题」）

- **候选提交能不能重建，取决于 bundle 制品在不在。** 结单证据里存的是
  `candidateSha` 与 bundle 制品的 `sha256`；只要 bundle 字节随备份回来了，
  就能在受信验证目录里 `git bundle verify` + 重建同一 SHA（RP-V01 的 rebuilder）。
  **bundle 制品若在备份时尚未 ready，这段历史就永久缺一块**——这是已知的、
  无法用恢复弥补的缺口。
- **身份换 issuer 会让签署记录「可读不可续」。** 历史签名仍能验（签名里带主体
  标识与时间），但新环境的新签名来自另一个主体命名空间，两者不能互相顶替。
  跨环境迁移时请把这一条写进验收记录。
- **时钟。** 所有可比较的时间都来自数据库 `now()`；新环境时区/时钟偏移会让
  「谁先谁后」的判断漂移。恢复后先 `SELECT now()` 对一次 NTP。

## 6. 恢复演练单要记什么

一次可交付的演练至少留下这些（`docs/verification/` 下与本文同目录）：

1. 环境表：主机、Postgres 版本、备份 id 与大小、制品数；
2. 逐步命令与**实际退出码**（`check` / `restore` / 恢复后抽查的 `psql` 查询）；
3. `restore-report.json` 原文；
4. 抽查证据：工单标题与 goal、正文与 `sha256` 自洽、制品盘上哈希与库里一致；
5. 停派证据：`harness_instance_health` 的 status/reason_code、held 行数、
   `occupiedSlots` 的读数；
6. RPO/RTO 实测值与负责人确认的目标值（两者不一致时写差距，不写「基本符合」）；
7. 外部依赖的重新绑定状态，以及第 5 节里那三条剩余差距的适用情况。

## 7. 已知限制

- 恢复只支持**整份**备份，不支持单表/单制品挑选恢复。要单点恢复，先把整份恢复
  到一个临时库再挑——那是一次独立操作，不要把两条路径混在一个脚本里。
- 恢复不负责清理旧环境。旧环境的容器、工作区、凭据必须**先**被确认销毁，
  否则新环境解冻后会出现两份执行。
- `--single-transaction` 让导库要么全成要么全不成，但它也会让大库的恢复需要
  相应大的 WAL/临时空间；空间不足时的失败信息在 `$TARGET_DIR/.restore-db.log`。
