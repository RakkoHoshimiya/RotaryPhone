-- Harness 探测结果：runner 交回来的「这台机器现在能不能跑」的观测。
--
-- 三张表的职责划分是有意的：
--   harness_probes        每一次回报的完整记录，追加写入，永不更新。被拒的
--                         回报也留在这里——「有人报了一个过期的结果」本身
--                         就是运维需要知道的信号，删掉它等于把故障藏起来。
--   harness_probe_state   每个实例当前被采信的那一次探测（哪份配置、哪个哈希、
--                         哪条 probe）。它回答「现有健康状态描述的是哪套参数」，
--                         也就让「旧配置的结果不许覆盖新状态」有了判据。
--   harness_instance_health（060 已建）只放结论。它没有配置版本列，因为
--                         结论必须能独立读出；把判据塞进结论表会让每次
--                         读健康都要做一次推断。
--
-- 为什么判据必须落库而不是靠内存比对：探测在 runner 进程里跑，回报走 HTTP，
-- 中间隔着队列、重试和网络分区。一个 12 秒前发出的探测，可能在一个配置变更
-- 之后才到达控制面。只有把「我采信的是哪个 config_version + config_hash」
-- 记下来，才能判断这份回报是描述现在，还是描述过去。

-- depends-on: 011-command-receipts, 012-project-events, 013-repositories, 014-repository-baselines, 060-harness-instances

CREATE TABLE harness_probes (
  id uuid PRIMARY KEY,
  instance_id uuid NOT NULL REFERENCES harness_instances (id) ON DELETE CASCADE,
  -- 回报里自称的配置版本。与 harness_instances.config_version 不一致时，
  -- 这条记录仍然留存，但不采信。
  config_version integer NOT NULL,
  -- runner 对「被探测的那份快照」算出的 sha256。同一 config_version 下
  -- 出现两个不同哈希，说明要么配置被绕过版本计数器改了，要么回报不可信，
  -- 两种都不该静默采信。
  config_hash char(64) NOT NULL,
  -- 探测发起方给的随机串。幂等键：同一实例同一 nonce 只落一次。
  probe_nonce text NOT NULL,
  request_id uuid REFERENCES harness_probe_requests (id) ON DELETE SET NULL,
  status text NOT NULL,
  reason_code text,
  failure text,
  -- 回报全文（已由 runner 脱敏）。保留原文，是因为「为什么当时判成降级」
  -- 一年后还要能复盘，而结论表只留得下一句话。
  result jsonb NOT NULL,
  -- 采信与否与理由。被拒的回报不写健康表，但理由必须写下来，
  -- 否则运维只会看到健康没变，不知道有人试过。
  accepted boolean NOT NULL,
  rejection text,
  -- 证据是否完整。分开记录，是因为「不采信」有两类完全不同的原因：
  -- 过期（rejection='stale-config'）与说不清（evidence_complete=false）。
  evidence_complete boolean NOT NULL DEFAULT false,
  reporter text NOT NULL,
  reported_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT harness_probes_config_version_positive CHECK (config_version >= 1),
  CONSTRAINT harness_probes_hash_shape CHECK (config_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT harness_probes_nonce_shape
    CHECK (probe_nonce ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$'),
  CONSTRAINT harness_probes_status_known
    CHECK (status IN ('ready', 'degraded', 'unknown', 'unavailable')),
  -- 与 060 的健康表同一条规则：说不清的状态必须带理由码。
  CONSTRAINT harness_probes_reason_required
    CHECK (status IN ('unknown', 'ready') OR reason_code IS NOT NULL),
  CONSTRAINT harness_probes_reason_known
    CHECK (
      reason_code IS NULL
      OR reason_code IN (
        'INSTALL_MISSING',
        'VERSION_MISMATCH',
        'PROTOCOL_INCOMPATIBLE',
        'AUTH_MISSING',
        'MODEL_UNLISTED',
        'WORKSPACE_FAILED',
        'CAPABILITY_MISSING'
      )
    ),
  CONSTRAINT harness_probes_result_is_object CHECK (jsonb_typeof(result) = 'object'),
  CONSTRAINT harness_probes_rejection_shape
    CHECK ((accepted AND rejection IS NULL) OR (NOT accepted AND rejection IS NOT NULL)),
  CONSTRAINT harness_probes_reporter_not_blank CHECK (btrim(reporter) <> ''),
  CONSTRAINT harness_probes_nonce_unique UNIQUE (instance_id, probe_nonce)
);

-- 每个实例当前被采信的那一次探测。可变（新的采信会推进指针），
-- 但只在「配置版本更新」或「同版本同哈希的新观测」时推进。
CREATE TABLE harness_probe_state (
  instance_id uuid PRIMARY KEY REFERENCES harness_instances (id) ON DELETE CASCADE,
  probe_id uuid NOT NULL REFERENCES harness_probes (id) ON DELETE CASCADE,
  config_version integer NOT NULL,
  config_hash char(64) NOT NULL,
  status text NOT NULL,
  reason_code text,
  -- 观测到的能力集合。与 harness_instance_versions.capabilities 的关系是：
  -- 后者是登记时**声明**的，这里是探测时**实际答应**的。派工要求的能力
  -- 必须两边都成立；只信声明就等于相信运维填的表格，只信观测就等于让一次
  -- 失败的握手永久剥夺能力。
  capabilities jsonb NOT NULL DEFAULT '{}'::jsonb,
  probed_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT harness_probe_state_config_version_positive CHECK (config_version >= 1),
  CONSTRAINT harness_probe_state_hash_shape CHECK (config_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT harness_probe_state_status_known
    CHECK (status IN ('ready', 'degraded', 'unknown', 'unavailable')),
  CONSTRAINT harness_probe_state_capabilities_is_object
    CHECK (jsonb_typeof(capabilities) = 'object')
);

CREATE INDEX harness_probes_by_instance ON harness_probes (instance_id, reported_at DESC);
CREATE INDEX harness_probes_rejected
  ON harness_probes (instance_id, reported_at DESC)
  WHERE NOT accepted;
