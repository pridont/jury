/**
 * Jury's own state, told to the terminal with the Program Status Protocol (OSC 7501):
 * https://www.superlogical.com/rex/docs/build/program-status
 *
 * A terminal that supports it shows a review that is ready but unread, as it would a build
 * that finished, without anyone watching the pane. One that does not must ignore the
 * sequence, so it is sent without asking first.
 */
export type State = 'idle' | 'working' | 'done' | 'error' | 'clear';

/** The escape sequence for one report. `msg` is one line; the protocol refuses control characters. */
export function programStatus(state: State, msg = '', progress?: number): string {
  const pairs = [`state=${state}`];
  if (state !== 'clear') pairs.push('app=jury');
  if (msg) {
    const line = msg.replace(/[\x00-\x1f\x7f]+/g, ' ').slice(0, 512);
    pairs.push(`msg=${Buffer.from(line, 'utf8').toString('base64')}`);
  }
  if (progress !== undefined && state === 'working') pairs.push(`progress=${Math.max(0, Math.min(100, Math.round(progress)))}`);
  return `\x1b]7501;${pairs.join(':')}\x1b\\`;
}
