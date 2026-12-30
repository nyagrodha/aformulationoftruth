/**
 * Recording one questionnaire answer.
 *
 * Shared by the questionnaire page and /api/questions/answer. The page used to
 * reach that endpoint over HTTP with only its jwt cookie; the endpoint wants an
 * Authorization header and a resume token, refused every call, and the page
 * moved on regardless, so no answer was kept. A handler that has already
 * authenticated the caller calls this function instead.
 *
 * recordAnswer() either stores the answer or throws. Callers must not advance
 * the session when it throws, and must not log what it throws.
 */

import { getSessionPubkey } from './questionnaire-session.ts';
import { storeEncryptedAnswer } from './gate_encrypt.ts';
import { breakglassRecipient } from './session-keys.ts';
import { increment } from './metrics.ts';

/**
 * Recipients for a session's answers.
 *
 * A session minted after per-session keys shipped always has a pubkey --
 * gate-submit fails closed, so one cannot exist without it -- and its answers
 * go to that key plus the offline break-glass key.
 *
 * A NULL pubkey means the session predates this feature. Those return an empty
 * list, which storeEncryptedAnswer sends as `recipients: []` and the gate reads
 * as "use my configured default": exactly the behaviour the session started
 * under. Throwing instead would break every questionnaire in flight at deploy
 * time, mid-run, at whichever question the respondent happened to be on.
 *
 * Such sessions stay readable by the global identity and simply never become
 * PDF-eligible -- /api/responses/deliver checks session_pubkey before offering
 * a copy, so nobody is promised a document that cannot be rendered.
 *
 * This branch is temporary. `sessions.legacy_recipients` counts every use; once
 * it reads zero for longer than a session can live, delete the branch and make
 * a missing pubkey an error again.
 */
export function recipientsForSession(sessionPubkey: string | null, breakglass: () => string): string[] {
  if (!sessionPubkey) {
    increment('sessions.legacy_recipients');
    return [];
  }
  // A thunk, not a string: breakglassRecipient() throws when unconfigured, and
  // an eagerly-evaluated argument would throw on the legacy path too -- turning
  // a missing env var into a failure for sessions that never needed the key.
  return [sessionPubkey, breakglass()];
}

export interface RecordAnswerArgs {
  sessionId: string;
  /** Canonical question index, 0-34. */
  questionIndex: number;
  /** The question as it was shown. */
  questionText: string;
  /** Plaintext. Ignored when `skipped`. */
  answer: string;
  skipped: boolean;
}

/**
 * Encrypt and store one answer through the gate. Throws if it was not stored.
 *
 * Recipients are resolved per session: the respondent's own key plus the
 * offline break-glass key. Answering a question again replaces the stored
 * answer; the gate keeps one row per session and question.
 */
export async function recordAnswer(args: RecordAnswerArgs): Promise<void> {
  const sessionPubkey = await getSessionPubkey(args.sessionId);
  await storeEncryptedAnswer({
    sessionId: args.sessionId,
    questionText: args.questionText,
    questionIndex: args.questionIndex,
    answer: args.skipped ? '' : args.answer,
    skipped: args.skipped,
    recipients: recipientsForSession(sessionPubkey, breakglassRecipient),
  });
}
