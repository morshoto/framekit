import { isolatedTag } from './ancestry.mjs';

const fields = ['release_tag', 'mode', 'expected_sha', 'confirm_publish', 'reason', 'caller_run_id'];
const modes = ['preflight', 'verify-only', 'repair-draft', 'publish-npm', 'resume-release'];
function requireValue(ok, code) {
  if (!ok) throw new Error('RECOVERY_INVALID_' + code);
}

/** Parse both workflow_dispatch string inputs and Actions typed inputs.
 * Never pass through undeclared controls, user paths, or command fragments. */
export function validateRecoveryInputs(input, ref) {
  requireValue(ref === 'refs/heads/main', 'REF');
  requireValue(input && typeof input === 'object' && !Array.isArray(input)
    && Object.keys(input).every(key => fields.includes(key)), 'FIELDS');
  const { release_tag, mode = 'preflight', expected_sha = '', confirm_publish = false,
    reason = '', caller_run_id = '' } = input;
  requireValue(typeof release_tag === 'string' && release_tag.length <= 64
    && /^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/.test(release_tag), 'TAG');
  requireValue(modes.includes(mode), 'MODE');
  requireValue((release_tag !== isolatedTag && expected_sha === '') || (typeof expected_sha === 'string' && /^[a-f0-9]{40}$/.test(expected_sha)), 'SHA');
  requireValue(caller_run_id === '' || (typeof caller_run_id === 'string' && /^[1-9]\d{0,19}$/.test(caller_run_id)), 'CALLER');
  requireValue([true, false, 'true', 'false'].includes(confirm_publish), 'CONFIRMATION');
  const publish = confirm_publish === true || confirm_publish === 'true';
  const publishing = mode === 'publish-npm' || mode === 'resume-release';
  requireValue(publish === publishing, 'CONFIRMATION');
  requireValue(typeof reason === 'string' && reason.length <= 200 && /^[\p{L}\p{M}\p{N} .,、。:;()!?/+#_-]*$/u.test(reason)
    && (!(publishing || mode === 'repair-draft') || /[\p{L}\p{N}]/u.test(reason)), 'REASON');
  return { release_tag, mode, expected_sha, confirm_publish:publish, reason:reason.trim(), caller_run_id };
}
