-- 077-acceptance-signatures.sql
--
-- 一次验收签署：谁、在什么证据上、为哪一个候选和哪一版报告签的字。
--
-- 四条结构理由：
--
-- 1. **签署是证据，不是状态。** 工单会前进、报告会再生成，签署行不动。所以这两张表
--    都只追加：没有 UPDATE，没有 DELETE。
--
-- 2. **撤销也是证据。** 撤销不是把原来那行改掉，而是另记一行「谁在什么时候、因为
--    什么撤的」。所以撤销单独一张表，两张表各自只追加。把 `revoked` 做成第一张表上
--    的布尔列会立刻和只追加触发器打架——这是设计时最该先想清楚的一步。
--
-- 3. **签署必须钉住它看见的那一版。** `candidate_sha`、`report_revision`、
--    `evidence_hash` 三者一起构成「我所审阅的东西」。只钉候选，报告可以事后重生成；
--    只钉报告，候选可以事后换掉。三样都在，签署的才是读者当时眼前那一页。
--
-- 4. **同一功能同一候选只认一条有效签署。** 因为「有效」要跨表看撤销，唯一索引表达
--    不了它，改用插入前的触发器；写入路径本来就持有项目行锁，所以不存在两条并发插入
--    互相看不见对方的窗口。应用层也查一遍，为的是给出可读的 409 而不是一个 23505。
--
-- 与相邻工单的边界：本表由 RP-V07 写入；RP-V03 的验收门通过 `SignatureLookup`
-- 按 `(project_id, work_order_id, candidate_sha)` 只读查询，不修改。

-- depends-on: 011-command-receipts, 012-project-events, 022-document-revisions, 023-document-review, 024-acceptance-criteria, 075-validation-results, 076-integration-records

CREATE TABLE acceptance_signatures (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  feature_id uuid NOT NULL,
  work_order_id uuid,
  document_id uuid NOT NULL,
  report_revision integer NOT NULL,
  report_sha256 char(64) NOT NULL,
  candidate_sha char(40) NOT NULL,
  evidence_hash char(64) NOT NULL,
  decision text NOT NULL,
  allows_deviation boolean NOT NULL DEFAULT false,
  criteria_total integer NOT NULL,
  criteria_verified integer NOT NULL,
  criteria_failed integer NOT NULL,
  criteria_unverified integer NOT NULL,
  required_total integer NOT NULL,
  required_unverified integer NOT NULL,
  deviations jsonb NOT NULL DEFAULT '[]'::jsonb,
  blockers jsonb NOT NULL DEFAULT '[]'::jsonb,
  note text,
  signed_by text NOT NULL,
  signed_at timestamptz NOT NULL DEFAULT now(),
  content_hash char(64) NOT NULL,
  CONSTRAINT acceptance_signatures_feature_fk
    FOREIGN KEY (project_id, feature_id) REFERENCES features (project_id, id) ON DELETE CASCADE,
  CONSTRAINT acceptance_signatures_work_order_fk
    FOREIGN KEY (project_id, work_order_id) REFERENCES work_orders (project_id, id)
      ON DELETE SET NULL (work_order_id),
  CONSTRAINT acceptance_signatures_document_fk
    FOREIGN KEY (document_id) REFERENCES documents (id) ON DELETE RESTRICT,
  CONSTRAINT acceptance_signatures_report_revision_positive CHECK (report_revision > 0),
  CONSTRAINT acceptance_signatures_sha_shape CHECK (candidate_sha ~ '^[0-9a-f]{40}$'),
  CONSTRAINT acceptance_signatures_hashes_shape CHECK (
    report_sha256 ~ '^[0-9a-f]{64}$' AND evidence_hash ~ '^[0-9a-f]{64}$' AND content_hash ~ '^[0-9a-f]{64}$'
  ),
  CONSTRAINT acceptance_signatures_decision_known CHECK (decision IN ('pass', 'conditional', 'reject')),
  CONSTRAINT acceptance_signatures_deviation_flag CHECK (
    (decision = 'conditional') = allows_deviation
  ),
  CONSTRAINT acceptance_signatures_pass_clean CHECK (
    decision <> 'pass' OR (criteria_failed = 0 AND criteria_unverified = 0 AND required_unverified = 0)
  ),
  CONSTRAINT acceptance_signatures_conditional_needs_deviation CHECK (
    decision <> 'conditional' OR jsonb_array_length(deviations) > 0
  ),
  CONSTRAINT acceptance_signatures_conditional_no_failures CHECK (
    decision <> 'conditional' OR criteria_failed = 0
  ),
  CONSTRAINT acceptance_signatures_reject_needs_reason CHECK (
    decision <> 'reject' OR (note IS NOT NULL AND btrim(note) <> '')
  ),
  CONSTRAINT acceptance_signatures_counts_sane CHECK (
    criteria_total >= 0
    AND criteria_verified >= 0
    AND criteria_failed >= 0
    AND criteria_unverified >= 0
    AND criteria_verified + criteria_failed + criteria_unverified = criteria_total
    AND required_total >= 0
    AND required_unverified >= 0
    AND required_unverified <= required_total
  ),
  CONSTRAINT acceptance_signatures_deviations_array CHECK (jsonb_typeof(deviations) = 'array'),
  CONSTRAINT acceptance_signatures_blockers_array CHECK (jsonb_typeof(blockers) = 'array'),
  CONSTRAINT acceptance_signatures_signed_by_not_blank CHECK (btrim(signed_by) <> ''),
  CONSTRAINT acceptance_signatures_note_length CHECK (note IS NULL OR char_length(note) <= 2000)
);

CREATE TABLE acceptance_signature_revocations (
  id uuid PRIMARY KEY,
  project_id uuid NOT NULL REFERENCES projects (id) ON DELETE CASCADE,
  signature_id uuid NOT NULL REFERENCES acceptance_signatures (id) ON DELETE CASCADE,
  reason text NOT NULL,
  revoked_by text NOT NULL,
  revoked_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT acceptance_signature_revocations_reason CHECK (btrim(reason) <> '' AND char_length(reason) <= 2000),
  CONSTRAINT acceptance_signature_revocations_by CHECK (btrim(revoked_by) <> '')
);

-- 验收门按 (项目, 工单, 候选) 查最新一条签署；撤销与否由应用 LEFT JOIN 撤销表判断。
CREATE INDEX acceptance_signatures_by_work_order
  ON acceptance_signatures (project_id, work_order_id, candidate_sha, signed_at DESC);

-- 功能页按时间倒序列出全部历史签署。
CREATE INDEX acceptance_signatures_by_feature
  ON acceptance_signatures (project_id, feature_id, signed_at DESC);

-- 「同一功能同一候选有没有活着的签署」是热路径（每次签署与每次验收门都要问）。
CREATE INDEX acceptance_signatures_by_candidate
  ON acceptance_signatures (project_id, feature_id, candidate_sha);

-- 报告修订被引用时反查：这一版报告被谁签过。
CREATE INDEX acceptance_signatures_by_report
  ON acceptance_signatures (document_id, report_revision, signed_at DESC);

CREATE INDEX acceptance_signature_revocations_by_signature
  ON acceptance_signature_revocations (signature_id);

CREATE OR REPLACE FUNCTION acceptance_signatures_no_double_live()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  IF EXISTS (
    SELECT 1
      FROM acceptance_signatures s
     WHERE s.project_id = NEW.project_id
       AND s.feature_id = NEW.feature_id
       AND s.candidate_sha = NEW.candidate_sha
       AND NOT EXISTS (
         SELECT 1 FROM acceptance_signature_revocations r WHERE r.signature_id = s.id
       )
  ) THEN
    RAISE EXCEPTION 'feature % already has a live acceptance signature for candidate %',
      NEW.feature_id, NEW.candidate_sha
      USING ERRCODE = '23505';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER acceptance_signatures_one_live
  BEFORE INSERT ON acceptance_signatures
  FOR EACH ROW EXECUTE FUNCTION acceptance_signatures_no_double_live();

CREATE OR REPLACE FUNCTION acceptance_signatures_append_only()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'acceptance signatures are append-only: % cannot be updated', OLD.id
    USING ERRCODE = '42501';
END;
$$;

CREATE OR REPLACE FUNCTION acceptance_signatures_delete_forbidden()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
  RAISE EXCEPTION 'acceptance signatures are append-only: % cannot be deleted', OLD.id
    USING ERRCODE = '42501';
END;
$$;

CREATE TRIGGER acceptance_signatures_no_update
  BEFORE UPDATE ON acceptance_signatures
  FOR EACH ROW EXECUTE FUNCTION acceptance_signatures_append_only();

CREATE TRIGGER acceptance_signatures_no_delete
  BEFORE DELETE ON acceptance_signatures
  FOR EACH ROW EXECUTE FUNCTION acceptance_signatures_delete_forbidden();

CREATE TRIGGER acceptance_signature_revocations_no_update
  BEFORE UPDATE ON acceptance_signature_revocations
  FOR EACH ROW EXECUTE FUNCTION acceptance_signatures_append_only();

CREATE TRIGGER acceptance_signature_revocations_no_delete
  BEFORE DELETE ON acceptance_signature_revocations
  FOR EACH ROW EXECUTE FUNCTION acceptance_signatures_delete_forbidden();

COMMENT ON TABLE acceptance_signatures IS
  '验收签署（只追加）。一行 = 一个人在一次验收上按下的那一次确认。';
COMMENT ON TABLE acceptance_signature_revocations IS
  '验收签署的撤销（只追加）。撤销不改写原签署，只让它不再有效。';
COMMENT ON COLUMN acceptance_signatures.report_revision IS
  '所审阅的那一版验收报告（documents.kind = acceptance_report 的 rev）；报告之后重生成不会改写这一行。';
COMMENT ON COLUMN acceptance_signatures.report_sha256 IS
  '该版报告的 sha256，与 report_revision 一起构成「我看到的正文」。';
COMMENT ON COLUMN acceptance_signatures.candidate_sha IS
  '被验收的交付候选。换候选就是另一次验收，前后两条签署互不覆盖。';
COMMENT ON COLUMN acceptance_signatures.evidence_hash IS
  'AcceptanceDraft.evidenceHash：签署时服务器重算的逐条证据指纹。';
COMMENT ON COLUMN acceptance_signatures.decision IS
  'pass = 全部必选通过；conditional = 有可选偏差且策略允许；reject = 退回。';
COMMENT ON COLUMN acceptance_signatures.allows_deviation IS
  '策略开关：是否允许以 conditional 有条件通过。为假时带未验证标准的签署只能是 reject。';
COMMENT ON COLUMN acceptance_signatures.deviations IS
  '有条件的偏差清单：[{stableId, reason}]；decision = conditional 时至少一条。';
COMMENT ON COLUMN acceptance_signatures.blockers IS
  '签署时服务器复核出的阻塞项，空数组才可能是 pass。';
COMMENT ON COLUMN acceptance_signatures.content_hash IS
  '这一行的指纹（不含时间），用于同一次签署的重放判定。';
