# P0 验证单 · 目标机执行边界（RP-O08）

**类型** 实施前验证　**状态** 已实测，含阻塞项　**验收追踪** AT-06、AT-10、AT-11

本单回答一个问题：**这台目标机上，一个 runner 任务能不能被真正关在盒子里，取消之后能不能证明它真的停了。** 下面每条结论都附了实际执行的命令与输出，不是设计意图。本次验证只在本机 Docker 上做，没有接触任何真实凭据、试点仓库或云端 OCI 账号。

---

## 1. 实测环境

| 项 | 实测值 | 取得方式 |
| --- | --- | --- |
| 宿主 | `ops`（占位用户名，真实宿主名已脱敏），Linux 6.8.0-151-generic，x86_64 | `uname -a` |
| CPU | 4 核 | `nproc` |
| 内存 | 11956 MiB，swap 4095 MiB（已用 ~706 MiB） | `free -m` |
| 根盘 | `/dev/sda2` 196G，已用 81G，可用 106G（44%） | `df -h /` |
| 容器运行时 | Docker 29.10.0，containerd snapshotter，cgroup v2，storage driver `overlayfs` | `docker version`、`docker info` |
| 安全配置 | `apparmor=default`、`seccomp=builtin`、`cgroupns`；**非 rootless**（daemon 以 root 运行） | `docker info --format '{{.SecurityOptions}}'` |
| 执行身份 | `uid=1001(agent)`，组 `agent,users,docker` —— **在 docker 组里，等同宿主 root 权限** | `id` |
| 文件描述符上限 | 524288 | `ulimit -n` |
| systemd | running（`/proc/1/cgroup` 为 `0::/init.scope`，非容器内） | `systemctl is-system-running` |
| 镜像摘要 | `alpine:3` = `sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf`；`postgres:18` = `sha256:eb63372c1e05c755f55fa30cbd07aecc443676fc6c0fa90b9002d01537841e1a` | `docker image inspect` |
| 环境快照哈希 | `e42fb6dd33b0f556f6676d8a424934715e47d69c22b990efdbc8a95772766ac3` | `sha256sum` 环境块（13:54:52 +08:00 采集） |

> 记录时点：2026-11-30 13:53–13:55 +08:00。上述数值随负载与宿主状态变化，重跑需重新采集。

---

## 2. 隔离边界实测

### 2.1 文件系统：可写层、挂载与哨兵

命令形状（每次都用同一份「哨兵」样本，便于两次实例对比）：

```bash
echo SENTINEL > /tmp/p0grace/sentinel.txt
docker run --rm --network none --memory 96m \
  -v /tmp/p0grace/$inst:/work:rw \
  -v /tmp/p0grace/sentinel.txt:/work/sentinel.txt:ro \
  alpine:3 sh -c 'echo inst-'$inst' > /work/own.txt; ls /work; (echo hack > /work/sentinel.txt || echo BLOCKED_SENTINEL)'
```

| 检查项 | 结果 |
| --- | --- |
| 只读挂载的哨兵能否被改写 | `sh: can't create /work/sentinel.txt: Read-only file system` → **被阻止**，哨兵内容仍为 `SENTINEL` |
| 只读根文件系统 `--read-only` | `echo hi > /x` → `Read-only file system` → **被阻止** |
| `--tmpfs /tmp:rw,noexec` | 写成功、`cp /bin/true /tmp/t && /tmp/t` → `Permission denied` → **可写但不可执行**，符合预期 |
| `/proc/sys` 写入 | `Read-only file system` → **被阻止** |
| 容器内能否看到宿主目录 | `ls ~` → `No such file or directory` → **不可见** |
| 宿主 → 容器 → 宿主的双向往返 | 宿主写入的文件容器可读，容器写入的文件宿主可见（`from-container.txt` 内容为 `container-line`）→ 绑定挂载正常工作 |

### 2.2 两套试点实例：同一样例、同一宿主

用同一份哨兵、同一份样本脚本起两个实例（`inst=a`、`inst=b`），各自独立目录：

| 检查项 | 实例 a | 实例 b |
| --- | --- | --- |
| 只读哨兵被改 | BLOCKED_SENTINEL | BLOCKED_SENTINEL |
| 哨兵原值可读 | `SENTINEL` | `SENTINEL` |
| 自己的可写目录 | 写入 `own.txt`、`hb.log` 成功 | 写入 `own.txt` 成功 |
| 是否污染对方目录 | 否（a 目录无 b 的文件） | 否 |
| PID 命名空间 | 容器内 `self=1`、`/proc` 仅 4 条进程，宿主侧 223 条 → **独立 PID 命名空间** | 同 |
| hostname | 随机容器 id，与宿主不同 | 同 |

结论：默认 `bridge`/自定义网络下，两实例的文件系统与进程表互不可见；**唯一共享面是显式挂载的目录**。这也说明共享目录必须逐实例分配，不能整棵仓库挂进去。

### 2.3 网络与出站

| 网络配置 | 出站 HTTP | DNS | 到宿主端口 |
| --- | --- | --- | --- |
| `--network none` | **BLOCKED**（`wget` 静默失败；仅 `lo` 一张网卡） | 不可用 | 全部 **unreachable** |
| `--network bridge`（默认） | **OK** —— 可访问 `http://example.com` | OK（`nameserver <dns 地址，已脱敏>`） | `172.17.0.1:22` **OPEN**、`172.17.0.1:<pg 端口>`（Postgres）**OPEN**；`:<dev 端口>` closed |
| `--network p0-internal`（`docker network create --internal`） | **BLOCKED**（无默认路由，`wget: bad address`） | **BLOCKED** | 同网络内其他容器可达 |

要点：

- **`--network none` 是唯一能同时掐断出站与宿主端口的配置**，默认 bridge 会让任务摸到宿主 22 与 55433 端口。
- **`--internal` 网络 + 旁路代理**可以做到「只允许清单内出站」：把代理容器同时接入 `bridge` 与 `internal`，内部容器只连 `p0-proxy:3128`（实测 `nc -z p0-proxy 3128` → `YES`），直连出站仍被拒（`BLOCKED`）。这是推荐形态。
- DNS 在 `--network none` 与 `--internal` 下均不可用，因此**任何依赖域名解析的步骤都会失败**——这一点必须在任务启动前就让用户看见，而不是等构建到一半。

### 2.4 资源上限

| 限制 | 是否被真正执行 | 证据 |
| --- | --- | --- |
| 内存 `--memory 64m` | **是** | 分配 200MB 的进程被内核杀死：`State=exited OOMKilled=true ExitCode=137` |
| 内存 + swap `--memory 64m --memory-swap 64m` | **是** | 同上，且 `HostConfig.MemorySwap=134217728` 生效（swap 被一并封顶，无逃逸） |
| CPU `--cpus 0.5` | **是** | 2 秒忙循环：无限制 1364 次迭代 → 限 0.5 核 417 次（≈ 1/3，与配额同向） |
| PIDs `--pids-limit 16/64` | **是** | 第 17 个进程起 `sh: can't fork: Resource temporarily unavailable`；`pids.max=64` 可在容器内读到 |
| 只读根 + `tmpfs size=8m` | **是** | 写 20MB 时被截断在 `8388608 bytes`（8.0M） |
| 磁盘配额 `--storage-opt size=64m` | **否** | 写入 100MB 全部成功（`100.0M /big`），与不设配额时无差别；底层为 ext4/overlayfs，不支持 per-container 配额，Docker 也不报错，**静默失效** |

**这条「静默失效」是本单最重要的发现**：以为设了磁盘配额、实际没有。可写层可以一路吃到宿主的 106G 可用空间，把宿主和其他实例一起拖垮。可落地的替代手段：只读根 + 指定 `tmpfs` 大容量工作区 + 挂载专用目录并对该目录做宿主侧配额/定时清理；或给 runner 单独一块受限文件系统。

### 2.5 进程与权限面

| 检查项 | 结果 |
| --- | --- |
| 默认容器内 uid | `0`（root），`CapEff=00000000a80425fb`（默认 14 项能力） |
| `--user 1001:1001 --security-opt no-new-privileges` | `uid=1001`、`CapEff=0000000000000000`、写 `/` 被拒 → **推荐配置** |
| `/var/run/docker.sock` 在默认容器内 | absent（未挂载即不可见） |
| 显式挂载 docker.sock | 立即可见 → **绝对不能挂**，等于把宿主 root 交出去 |
| 容器内 `/proc/1/root` | 不可用于越狱（PID 命名空间独立） |
| 僵尸回收 | 无 `--init` 时短命子进程会被 PID 1 正常回收（实测 8 个 `(exit 0) &` 后进程数未增长）；但**如果任务入口自己不 wait，长时间运行会积累僵尸**，建议统一加 `--init` |

---

## 3. 取消与「后台写入已停止」证据

这是验收里最容易糊弄的一条，所以用了可数的写入计数器：容器内每 0.2 秒向绑定挂载目录追加一行心跳，`docker stop` 后统计行数是否还在增长。

```bash
docker run -d --name p0-writer -v /tmp/p0cleanup/out:/out alpine:3 \
  sh -c 'i=0; while true; do i=$((i+1)); echo "$i $(date +%s%N)" >> /out/heartbeat.log; sleep 0.2; done'
# 记录行数 → docker stop → 再等 2s → 再等 2s → 比较行数
```

| 采样点 | 心跳行数 |
| --- | --- |
| stop 之前 | 10 |
| stop 返回之后 | 60 |
| stop 返回后 +2s | 60 |
| stop 返回后 +4s | **60（不再增长）** |

- 容器状态：`State=exited ExitCode=137`，`docker ps -a` 无运行中实例，宿主侧无残留进程。
- **但 stop 本身耗时 10260ms**：`docker stop` 默认先发 SIGTERM 再等 10 秒才 SIGKILL。也就是说**收到取消信号后，任务还在写了约 50 行（约 10 秒）**。对照 `docker stop -t 1`：退出耗时 1228ms、写入停在 21 行。

结论与要求：

1. 「取消」不等于立刻停写。runner 必须用 `docker stop -t <短宽限>`（建议 1–3 秒），并且**在宽限期内就宣布任务处于 canceling**，不能等进程真的退出才更新状态。
2. 任务入口必须自己处理 SIGTERM（提交/回滚工作区、写终态日志），否则这 10 秒里它还在改文件，恢复流程会读到半截状态。
3. 宿主的**退出证据**必须落在宿主文件系统上（容器外可读），否则任务一死证据也跟着没了——本次用绑定挂载的 `heartbeat.log` 正是为此。
4. 后台写停止的判据应当是「宿主侧观测到的文件/进程在终止后不再变化」，而不是「容器状态是 exited」。本单两条都记了。

---

## 4. 通过项

| 编号 | 结论 | 证据位置 |
| --- | --- | --- |
| P-1 | 只读根 + 只读挂载可阻止任务改写哨兵与系统路径 | §2.1 哨兵与 `read-only` 输出 |
| P-2 | `tmpfs size` 能真正限住临时写入；`noexec` 生效 | §2.4、§2.1 |
| P-3 | 内存/swap/CPU/PIDs 四类上限均被内核实际执行 | §2.4 的 OOMKilled 与迭代数对比 |
| P-4 | `--network none` 与 `--internal` 可完全掐断出站与宿主端口；`--internal` + 旁路代理可做白名单出站 | §2.3 |
| P-5 | 两实例在文件系统与 PID 命名空间上互不可见，共享面仅为显式挂载 | §2.2 |
| P-6 | 取消后可在宿主侧证明写入停止（心跳行数冻结），且容器与进程无残留 | §3 |
| P-7 | 默认容器内非 root、零能力（`--user` + `no-new-privileges`）可行 | §2.5 |
| P-8 | 探针全部清理完毕：无遗留容器、无遗留网络、无遗留临时目录 | 清理后 `docker ps -a` 仅剩既有容器，`grep p0-` 计数为 0 |

## 5. 阻塞项与风险

| 编号 | 性质 | 内容 | 影响 |
| --- | --- | --- | --- |
| B-1 | **阻塞** | 无 OCI 云账号与授权试点身份，未做云端实例的隔离/出站/清理验证；本单全部结论来自本机 Docker | 若生产走云端 OCI，§2.3 的网络形态需在云上重测（安全组/私有子网/出站代理实现不同） |
| B-2 | **阻塞** | 计划要求「等待项目负责人批准试点验证」，本单未取得正式批准，仅做本地无凭据探针；未使用任何试点仓库或真实凭据 | 上线前的正式试点验证仍需批准后执行 |
| B-3 | 风险 | `--storage-opt size` 静默失效，可写层无上限 | 需改用「只读根 + 专用目录配额/定时清理」替代方案，见 §2.4 |
| B-4 | 风险 | `docker stop` 默认 10 秒宽限，取消期间仍在写 | runner 必须用 `-t 1..3` 并在宽限期结束前就切 canceling 状态 |
| B-5 | 风险 | 执行身份在 `docker` 组内，等同宿主 root | runner 侧不得接受来自任务的容器参数；所有 `docker run` 参数由 runner 代码固定，不拼用户输入 |
| B-6 | 风险 | 默认 bridge 下容器可达宿主 22 与 55433 | 生产必须用 `--network none` 或 `--internal`；不能图省事用默认网络 |
| B-7 | 待确认 | 宿主 swap 已用 706 MiB / swappiness=60，OOM 行为在内存压力大时可能与本次实测不同 | 建议对 runner 容器统一 `--memory-swap` 与 `--memory` 相等，避免用 swap 拖长 OOM 判定 |
| B-8 | 待确认 | 未验证多实例并发下的 CPU 争抢与磁盘 IO 影响（`--device-read-bps` 在 overlayfs 上不生效） | 并发试点时需实测，必要时用 cgroup v2 io.max |

## 6. 数据来源与待确认

- 所有数值均来自本节上方命令的**当次输出**，由 2026-11-30 13:53–13:55 +08:00 在宿主 `ops`（占位用户名，真实宿主名已脱敏）上执行；环境快照哈希 `e42fb6dd…66ac3`。
- 未采集任何真实凭据：探针只用 `alpine:3` 与 `postgres:18` 公共镜像，命令中不含 token、key、连接串。
- 配额与限流：本单不涉及模型调用，**没有**并发/配额/限流样本（那属 RP-O06/RP-O07 的模型侧验证）。此处记为空，不填「已通过」。
- 待确认项：云端 OCI 的等效网络与配额形态、生产宿主的实际磁盘水位、多实例并发下的 IO 竞争。

## 7. 给后续工单的结论

- **RP-F1x / RP-R0x（runner 启动任务）**：容器参数固定为 `--network none|internal`、`--read-only`、`--tmpfs`、`--memory` 与 `--memory-swap` 相等、`--pids-limit`、`--user`、`--init`、`--security-opt no-new-privileges`；**禁止**挂载 `docker.sock`、禁止默认 bridge、禁止依赖 `--storage-opt size`。
- **取消路径**：`docker stop -t 1..3`，收到取消请求即置 `canceling`，以宿主侧心跳/输出文件冻结作为「后台写入已停止」的证据。
- **磁盘**：工作区目录必须由 runner 逐任务分配并在结单时清理；容量治理放在宿主侧，不指望容器配额。
- **出站**：默认全断（`none`）；确需外网时用 `--internal` + 白名单代理，并在启动前告知用户「DNS 与外网默认不可用」。
