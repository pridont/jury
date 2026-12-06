/** A mouse report in SGR form: `ESC [ < button ; x ; y M` (pressed) or `m` (released). */
export type MouseReport = { button: number; x: number; y: number; pressed: boolean };

/**
 * Take the mouse reports out of terminal input, leaving the keys. A report cut off at the end
 * of a read is held back in `rest`, to go in front of the next one: passed on, its tail would
 * be read as keys (`;40M` ends in M, which marks a whole step). That includes a read ending
 * at `ESC [`, before the `<` that says it is a report; an arrow key cut there arrives whole
 * this way too. Anything shaped like a report is removed, even a malformed one.
 *
 * A report cut right after its ESC still leaks: a lone ESC is the Esc key, and holding it
 * back would need a timeout. Terminals write a report in one go, so that is left for now.
 */
export function takeMouse(input: string): { keys: string; reports: MouseReport[]; rest: string } {
  const reports: MouseReport[] = [];
  // eslint-disable-next-line no-control-regex
  const cut = /\x1b\[(?:<[\d;]*)?$/.exec(input);
  const rest = cut ? cut[0] : '';
  const whole = cut ? input.slice(0, cut.index) : input;
  // eslint-disable-next-line no-control-regex
  const keys = whole.replace(/\x1b\[<([\d;]*)([Mm])/g, (_, params: string, kind: string) => {
    const [button = '', x = '0', y = '0'] = params.split(';');
    if (button !== '') reports.push({ button: Number(button), x: Number(x), y: Number(y), pressed: kind === 'M' });
    return '';
  });
  return { keys, reports, rest };
}
