import * as vscode from 'vscode';
import type { Session } from '../session.js';

/** Holds the active session and announces when it is replaced or closed. */
export class SessionHost implements vscode.Disposable {
  private current: Session | null = null;
  private readonly changed = new vscode.EventEmitter<Session | null>();
  readonly onDidChange = this.changed.event;

  get active(): Session | null {
    return this.current;
  }

  open(session: Session): Session {
    this.close();
    this.current = session;
    void vscode.commands.executeCommand('setContext', 'jury.active', true);
    void vscode.commands.executeCommand('setContext', 'jury.pr', session.spec.kind === 'pr');
    this.changed.fire(session);
    return session;
  }

  close(): void {
    if (!this.current) return;
    this.current.close();
    this.current = null;
    void vscode.commands.executeCommand('setContext', 'jury.active', false);
    void vscode.commands.executeCommand('setContext', 'jury.pr', false);
    this.changed.fire(null);
  }

  dispose(): void {
    this.close();
    this.changed.dispose();
  }
}
