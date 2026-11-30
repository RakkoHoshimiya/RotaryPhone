-- Harness 实例目录：项目可以派工过去的那批机器级资源。
--
-- 登记是部署操作，不是项目操作：一个实例绑定一个可执行文件、一个镜像摘要和一个
-- **共享的**并发预算。如果每个项目各持一行，N 个项目就能各自承诺同一份 CPU，
-- 预算也就失去意义。计划里说的「项目负责人选择预先注册的实例」是选择侧，
-- 本文件是登记侧，两侧因此没有外键——目录不下属于任何项目，选择关系在
-- 工单和任务包里冻结（W06）。
--
-- 两个计数器，因为它们回答不同的问题：
--   revision        任何改动（改名、启停、改配置）都推进。PATCH 带
--                   expectedRevision 回来，用于发现丢失的更新。
--   config_version  只在「冻结的配置」变化时推进。工单冻结它，于是
--                   「这次运行是哪套参数产生的」在后续编辑之后仍然答得出来。
-- 分成两个，运维才能把实例关掉再打开，而不作废所有已经冻结它的工单。

-- depends-on: 010-projects, 011-command-receipts, 012-project-events

CREATE TABLE harness_instances (
  id uuid PRIMARY KEY,
  name text NOT NULL,
  kind text NOT NULL,
  enabled boolean NOT NULL DEFAULT true,
  revision integer NOT NULL DEFAULT 1,
  config_version integer NOT NULL DEFAULT 1,
  created_by text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT harness_instances_name_format
    CHECK (name ~ '^[a-z0-9][a-z0-9._-]{0,62}$'),
  -- 只认两类原生接口：映射缺失时宁可登记不上，也不要让一个拼错的类型在
  -- 派工时才变成「找不到适配器」。
  CONSTRAINT harness_instances_kind_known
    CHECK (kind IN ('codex', 'deepseek-acp')),
  CONSTRAINT harness_instances_revision_positive CHECK (revision >= 1),
  CONSTRAINT harness_instances_config_version_positive CHECK (config_version >= 1),
  CONSTRAINT harness_instances_name_key UNIQUE (name)
);

-- 固定配置版：追加写入，永不更新。
--
-- 工单冻结的就是 (instance_id, version) 这一对；即使实例后来改了模型或并发，
-- 这一行仍然原样可读，运行记录因此不会在事后被「解释成」另一套参数。
CREATE TABLE harness_instance_versions (
  instance_id uuid NOT NULL REFERENCES harness_instances (id) ON DELETE CASCADE,
  version integer NOT NULL,
  config jsonb NOT NULL,
  capabilities jsonb NOT NULL,
  frozen_by text NOT NULL,
  frozen_at timestamptz NOT NULL DEFAULT now(),

  PRIMARY KEY (instance_id, version),

  CONSTRAINT harness_instance_versions_version_positive CHECK (version >= 1),
  CONSTRAINT harness_instance_versions_config_is_object
    CHECK (jsonb_typeof(config) = 'object'),
  CONSTRAINT harness_instance_versions_capabilities_is_object
    CHECK (jsonb_typeof(capabilities) = 'object'),

  -- 配置里只能是「引用」而不是「材料」。envRefs 存的是环境变量名，
  -- credentialRef 存的是凭据存储里的条目名；任何键名叫 token / secret /
  -- password / apiKey 的字段一律拒收，因为目录是可读的，一旦能写进一个
  -- 长寿命密钥，它就一定会被写进去。
  CONSTRAINT harness_instance_versions_config_no_secrets
    CHECK (
      config::text !~* '"(api_?key|access_?key|secret|password|passwd|token|authorization|private_?key|credentials?)"\s*:'
    )
);

-- 健康与探测结果。probe 路由只登记意图（下面那张表），执行在 H11，
-- 结果回写在这里，写回时必须带机器可读的理由码——人读的一句话不能
-- 让调度器判断「该不该派工」。
CREATE TABLE harness_instance_health (
  instance_id uuid PRIMARY KEY REFERENCES harness_instances (id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'unknown',
  reason_code text,
  detail jsonb NOT NULL DEFAULT '{}'::jsonb,
  probed_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),

  CONSTRAINT harness_instance_health_status_known
    CHECK (status IN ('unknown', 'ready', 'degraded', 'unavailable')),
  CONSTRAINT harness_instance_health_detail_is_object
    CHECK (jsonb_typeof(detail) = 'object'),
  -- 不可用与降级都必须给出理由码：没有理由码的「不可用」是让人去翻日志的
  -- 不可用，而调度器需要的是一个可以分支判断的值。
  CONSTRAINT harness_instance_health_reason_required
    CHECK (status IN ('unknown', 'ready') OR reason_code IS NOT NULL),
  CONSTRAINT harness_instance_health_reason_known
    CHECK (
      reason_code IS NULL
      OR reason_code IN (
        'INSTALL_MISSING',
        'VERSION_MISMATCH',
        'PROTOCOL_INCOMPATIBLE',
        'AUTH_MISSING',
        'MODEL_UNLISTED',
        'WORKSPACE_FAILED',
        'CAPABILITY_MISSING',
        'CONCURRENCY_EXHAUSTED',
        'PROBE_STALE'
      )
    )
);

-- 探测意图。「POST /{id}/probe」落在这里，不含任何探测动作：
-- 请求方（控制面）与执行方（runner）是不同进程，控制面只排队。
CREATE TABLE harness_probe_requests (
  id uuid PRIMARY KEY,
  instance_id uuid NOT NULL REFERENCES harness_instances (id) ON DELETE CASCADE,
  config_version integer NOT NULL,
  requested_by text NOT NULL,
  requested_at timestamptz NOT NULL DEFAULT now(),
  status text NOT NULL DEFAULT 'requested',

  CONSTRAINT harness_probe_requests_config_version_positive CHECK (config_version >= 1),
  CONSTRAINT harness_probe_requests_status_known
    CHECK (status IN ('requested', 'running', 'completed', 'failed', 'superseded'))
);

-- 读路径永远是「按名字列目录」与「哪些探测还没跑」。
CREATE INDEX harness_instances_by_name ON harness_instances (name);
CREATE INDEX harness_probe_requests_pending
  ON harness_probe_requests (instance_id, requested_at)
  WHERE status = 'requested';
