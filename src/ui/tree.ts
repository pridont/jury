import { basename, dirname } from 'node:path/posix';
import * as vscode from 'vscode';
import type { FileChange } from '../git/parse.js';
import type { Session } from '../session.js';
import type { SessionHost } from './host.js';
import type { Activity } from './activity.js';
import type { Cohort, Comment, Layer, Risk } from '../model/types.js';
import { questionLines } from './walkthrough.js';

export type Node =
  | { type: 'message'; text: string; icon?: string; loader?: boolean }
  | { type: 'status'; text: string }
  | { type: 'orphans' }
  | { type: 'orphan'; comment: Comment }
  | { type: 'cohort'; cohort: Cohort; index: number }
  | { type: 'layer'; cohortIndex: number; layerIndex: number; cohort: Cohort; layer: Layer }
  | {
      type: 'layerFile';
      cohortIndex: number;
      layerIndex: number;
      cohort: Cohort;
      layer: Layer;
      path: string;
    };

/**
 * The shape of the review and nothing else: cohorts, and what each is made of.
 * Prose belongs in the tooltip and the walkthrough, where there is room for it.
 */
export class StackTree implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<Node | undefined>();
  readonly onDidChangeTreeData = this.changed.event;

  constructor(
    private readonly host: SessionHost,
    /** The running step, shown with its loading icon as the first row of the tree. */
    private readonly activity: Activity,
    private readonly extension: vscode.Uri,
  ) {
    host.onDidChange(() => this.refresh());
    activity.onDidChange(() => this.refresh());
  }

  /**
   * The animated loading icon, as a light and dark pair the editor picks from.
   *
   * Both are built into `dist/loaders/` at build time and live inside the extension, which
   * is where the activity bar icon is served from too. Copies written somewhere else at
   * runtime — a storage folder, say — add a directory the renderer may decline to serve and
   * a window in which the files do not exist yet.
   */
  private loaderIcon(): { light: vscode.Uri; dark: vscode.Uri } {
    const file = (theme: 'light' | 'dark') =>
      vscode.Uri.joinPath(this.extension, 'dist', 'loaders', `jury-loading-${theme}.svg`);
    return { light: file('light'), dark: file('dark') };
  }

  /**
   * Leave fully reviewed cohorts and layers out of the tree. The reading order is untouched:
   * stepping still lands on them, the tree simply has no row to select.
   */
  hideReviewed = false;

  /** Scaffolding hunk ids, rebuilt on every refresh: classification edits hunks in place. */
  private scaffolding: Set<string> | null = null;

  /**
   * How much of a row a person is expected to read, and how much of that they have.
   * Scaffolding is left out of both, as the status bar leaves it out of the whole review.
   */
  private progressOf(session: Session, hunkIds: readonly string[]): { reviewed: number; total: number } {
    const scaffolding = (this.scaffolding ??= new Set(
      session.files.flatMap((file) => file.hunks.filter((hunk) => hunk.scaffolding).map((hunk) => hunk.id)),
    ));
    const read = hunkIds.filter((id) => !scaffolding.has(id));
    return { reviewed: read.filter((id) => session.marks.has(id)).length, total: read.length };
  }

  /** "3/7", counted the way the view's own total is, so the rows add up to it. */
  private progressNote(session: Session | null, hunkIds: readonly string[]): string {
    if (!session) return '';
    const { reviewed, total } = this.progressOf(session, hunkIds);
    return total > 0 ? `${reviewed}/${total}` : '';
  }

  /** Nothing left to read — so scaffolding, which is never counted, goes too. */
  private hidden(session: Session, hunkIds: readonly string[]): boolean {
    if (!this.hideReviewed) return false;
    const { reviewed, total } = this.progressOf(session, hunkIds);
    return reviewed === total;
  }

  refresh(node?: Node): void {
    this.scaffolding = null;
    this.changed.fire(node);
  }

  getTreeItem(node: Node): vscode.TreeItem {
    const session = this.host.active;

    switch (node.type) {
      case 'message': {
        const item = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None);
        item.id = 'message';
        item.contextValue = 'message';
        if (node.loader) item.iconPath = this.loaderIcon();
        else if (node.icon) item.iconPath = new vscode.ThemeIcon(node.icon);
        return item;
      }

      case 'status': {
        const item = new vscode.TreeItem(node.text, vscode.TreeItemCollapsibleState.None);
        item.id = 'status';
        item.contextValue = 'status';
        item.iconPath = this.loaderIcon();
        return item;
      }

      case 'cohort': {
        const scaffolding = node.cohort.kind === 'scaffolding';
        // A cohort of one layer says everything its child would. Expanding it to a row that
        // repeats the title is noise, so it becomes that row: openable, tickable, one line.
        const only = node.cohort.layers.length === 1 ? node.cohort.layers[0] : undefined;
        // Becoming that row must not take the row's children with it: a single step spanning
        // files still expands to them, or those files exist nowhere in the tree at all.
        const spans = only !== undefined && only.paths.length > 1;

        const item = new vscode.TreeItem(
          scaffolding ? node.cohort.title : `${node.index + 1}. ${node.cohort.title}`,
          only && !spans
            ? vscode.TreeItemCollapsibleState.None
            : scaffolding
              ? vscode.TreeItemCollapsibleState.Collapsed
              : vscode.TreeItemCollapsibleState.Expanded,
        );

        item.id = `co:${node.cohort.id}`;
        const hunks = node.cohort.layers.reduce((n, layer) => n + layer.hunkIds.length, 0);
        const onlyPath = only?.paths.length === 1 ? only.paths[0] : undefined;
        const files = new Set(node.cohort.layers.flatMap((layer) => layer.paths)).size;
        const where = onlyPath ?? `${files} file${files === 1 ? '' : 's'}`;
        // A cohort of one layer stands in for that layer, so it says what the layer row would.
        const notes = only ? notesOn(session, only.hunkIds) : 0;
        item.description = [
          // Before reading, not after: the title may have set an expectation the code breaks.
          node.cohort.mismatch ? 'not as described' : '',
          notes > 0 ? `${notes} note${notes === 1 ? '' : 's'}` : '',
          only ? changedNote(session, only.hunkIds) : '',
          this.progressNote(session, node.cohort.layers.flatMap((layer) => layer.hunkIds)),
          onlyPath ? statusNote(session, onlyPath) : '',
          where,
          count(session, hunks),
        ]
          .filter(Boolean)
          .join(' · ');
        const prose =
          node.cohort.summary || (onlyPath ? (session?.summaries.get(onlyPath) ?? '') : '') || node.cohort.title;
        const risk = node.cohort.risk === 'low' ? '' : `${node.cohort.risk} risk`;
        item.tooltip = new vscode.MarkdownString(
          prose +
            (risk ? `\n\n**${risk[0]!.toUpperCase()}${risk.slice(1)}**${node.cohort.riskReason ? `: ${node.cohort.riskReason}` : ''}` : '') +
            (node.cohort.mismatch ? `\n\n**Not as described:** ${node.cohort.mismatch}` : '') +
            (node.cohort.questions?.length
              ? `\n\nCheck while reading:\n\n${questionLines(node.cohort.questions).join('\n')}`
              : ''),
        );
        // Medium and high differ only by colour on screen; a screen reader gets the word.
        item.accessibilityInformation = {
          label: [item.label, risk, item.description].filter(Boolean).join(', ') as string,
        };

        // Every cohort row carries a tick and an icon, whatever shape the cohort is. Rows at
        // one depth have to line up: a row that alone has a checkbox and an icon starts its
        // label some 36px right of its siblings, and the tree's own indent is 8px, so that
        // shift reads as being nested under the row above rather than as a sibling of it.
        // A mismatch takes the icon: the description saying so is the first thing a long title
        // pushes off the row, and it has to be seen before the code is. The risk is still in the
        // tooltip, the walkthrough and what a screen reader hears.
        const icon = node.cohort.mismatch
          ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('list.warningForeground'))
          : riskIcon(node.cohort.risk);
        if (icon) item.iconPath = icon;
        else if (!onlyPath) item.iconPath = new vscode.ThemeIcon('layers');
        item.contextValue = scaffolding ? 'cohort-scaffolding' : 'cohort';

        item.checkboxState = tick(session, node.cohort.layers.flatMap((layer) => layer.hunkIds));

        if (only) {
          if (onlyPath) item.resourceUri = vscode.Uri.file(onlyPath);
          item.command = {
            command: 'jury.openLayer',
            title: 'Open',
            arguments: [node.index, 0],
          };
        }
        return item;
      }

      case 'orphans': {
        const count = session?.comments.filter((comment) => comment.orphaned).length ?? 0;
        const item = new vscode.TreeItem(
          'Notes whose code is gone',
          vscode.TreeItemCollapsibleState.Expanded,
        );
        item.id = 'orphans';
        item.description = `${count}`;
        item.iconPath = new vscode.ThemeIcon('unverified', new vscode.ThemeColor('list.warningForeground'));
        item.tooltip = new vscode.MarkdownString(
          'The code these notes were written about is no longer in the diff. Re-pin one to a hunk, or discard it.',
        );
        item.contextValue = 'orphans';
        return item;
      }

      case 'orphan': {
        const first = node.comment.body.split('\n')[0] ?? '';
        const item = new vscode.TreeItem(first, vscode.TreeItemCollapsibleState.None);
        item.id = `orphan:${node.comment.id}`;
        item.tooltip = new vscode.MarkdownString(node.comment.body);
        item.iconPath = new vscode.ThemeIcon('comment');
        item.contextValue = 'orphan';
        return item;
      }

      case 'layerFile': {
        const item = new vscode.TreeItem(basename(node.path), vscode.TreeItemCollapsibleState.None);
        item.id = fileId(node.cohort, node.layer, node.path);
        const hunks = session?.hunksIn(node.layer.hunkIds, node.path) ?? [];
        const notes = notesOn(session, hunks);
        item.description = [
          notes > 0 ? `${notes} note${notes === 1 ? '' : 's'}` : '',
          changedNote(session, hunks),
          statusNote(session, node.path),
          directory(node.path),
          count(session, hunks.length),
        ]
          .filter(Boolean)
          .join(' · ');
        item.resourceUri = vscode.Uri.file(node.path);
        item.tooltip = new vscode.MarkdownString(session?.summaries.get(node.path) ?? node.path);
        item.checkboxState = tick(session, hunks);
        item.contextValue = 'layerFile';
        item.command = {
          command: 'jury.openLayerFile',
          title: 'Open',
          arguments: [node.cohortIndex, node.layerIndex, node.path],
        };
        return item;
      }

      case 'layer': {
        // A heuristic layer is a file; a model's layer is a step that may span several. Use
        // the paths it recorded rather than reading the title as if it were one.
        const single = node.layer.paths.length === 1 ? node.layer.paths[0] : undefined;
        // The heuristic names a layer after its file, and that row should read as the file.
        // A model's layer is a step, and overwriting "Diff a commit against its first
        // parent" with `source.ts` turns the reading order back into the alphabetical file
        // list this whole thing exists to replace. So the file moves to the description.
        const named = single !== undefined && node.layer.title === single;
        const label = named && single !== undefined ? basename(single) : node.layer.title;
        // A step that spans files opens as those files; it also expands to them, so what it
        // touches is visible without opening anything.
        const item = new vscode.TreeItem(
          label,
          single ? vscode.TreeItemCollapsibleState.None : vscode.TreeItemCollapsibleState.Collapsed,
        );
        item.id = layerId(node.cohort, node.layer);
        const notes = notesOn(session, node.layer.hunkIds);
        const summary = single ? session?.summaries.get(single) : undefined;
        const where = single
          ? named
            ? directory(single)
            : single
          : `${node.layer.paths.length} file${node.layer.paths.length === 1 ? '' : 's'}`;
        // Notes first: in a narrow view the tail is what gets truncated, and "there is
        // something written here" matters more than the hunk count it would push off.
        item.description = [
          notes > 0 ? `${notes} note${notes === 1 ? '' : 's'}` : '',
          changedNote(session, node.layer.hunkIds),
          this.progressNote(session, node.layer.hunkIds),
          single ? statusNote(session, single) : '',
          where,
          count(session, node.layer.hunkIds.length),
        ]
          .filter(Boolean)
          .join(' · ');
        // The model's sentence when there is one, the heuristic's description otherwise.
        item.tooltip = new vscode.MarkdownString(node.layer.summary || summary || label);
        if (single) item.resourceUri = vscode.Uri.file(single);
        else item.iconPath = new vscode.ThemeIcon('layers');
        item.checkboxState = tick(session, node.layer.hunkIds);
        item.contextValue = node.cohort.kind === 'scaffolding' ? 'layer-scaffolding' : 'layer';
        item.command = {
          command: 'jury.openLayer',
          title: 'Open',
          arguments: [node.cohortIndex, node.layerIndex],
        };
        return item;
      }
    }
  }

  getChildren(node?: Node): Node[] {
    const session = this.host.active;
    if (!session) return [];

    if (!node) {
      if (session.error) return [{ type: 'message', text: session.error, icon: 'error' }];
      if (session.loading) {
        return [{ type: 'message', text: `Reading ${session.title}…`, icon: 'loading~spin', loader: true }];
      }
      if (session.cohorts.length === 0) return [{ type: 'message', text: 'No changes to review.' }];

      const nodes: Node[] = session.cohorts
        .map((cohort, index) => ({ type: 'cohort', cohort, index }) as const)
        .filter((node) => !this.hidden(session, node.cohort.layers.flatMap((layer) => layer.hunkIds)));
      if (nodes.length === 0) nodes.push({ type: 'message', text: 'Everything is reviewed.', icon: 'check-all' });
      const running = this.activity.current;
      if (running) nodes.unshift({ type: 'status', text: running });
      // Orphaned notes get their own section rather than vanishing with the code they were
      // about. Last, so they never push the reading order down the view.
      if (session.comments.some((comment) => comment.orphaned)) nodes.push({ type: 'orphans' });
      return nodes;
    }

    if (node.type === 'orphans') {
      return session.comments
        .filter((comment) => comment.orphaned)
        .map((comment) => ({ type: 'orphan', comment }) as Node);
    }

    if (node.type === 'layer') {
      if (node.layer.paths.length <= 1) return [];
      return node.layer.paths.map((path) => ({
        type: 'layerFile',
        cohortIndex: node.cohortIndex,
        layerIndex: node.layerIndex,
        cohort: node.cohort,
        layer: node.layer,
        path,
      }));
    }

    if (node.type === 'cohort') {
      const only = node.cohort.layers.length === 1 ? node.cohort.layers[0] : undefined;
      if (only) {
        // The cohort row already says what the layer would, so the layer row is skipped —
        // but its files are rows of their own, hanging off the cohort instead.
        if (only.paths.length <= 1) return [];
        return only.paths.map((path) => ({
          type: 'layerFile',
          cohortIndex: node.index,
          layerIndex: 0,
          cohort: node.cohort,
          layer: only,
          path,
        }));
      }
      return node.cohort.layers
        .map((layer, layerIndex) => ({
          type: 'layer' as const,
          cohortIndex: node.index,
          layerIndex,
          cohort: node.cohort,
          layer,
        }))
        .filter((child) => !this.hidden(session, child.layer.hunkIds));
    }

    return [];
  }

  getParent(node: Node): Node | undefined {
    if (node.type === 'layerFile') {
      // When the cohort collapsed to its only layer, the cohort row is the parent. Naming
      // the layer row here would name an element the tree never rendered, and reveal — which
      // walks this chain — would not find the file it was asked to select.
      if (node.cohort.layers.length === 1) {
        return { type: 'cohort', cohort: node.cohort, index: node.cohortIndex };
      }
      return {
        type: 'layer',
        cohortIndex: node.cohortIndex,
        layerIndex: node.layerIndex,
        cohort: node.cohort,
        layer: node.layer,
      };
    }
    if (node.type !== 'layer') return undefined;
    return { type: 'cohort', cohort: node.cohort, index: node.cohortIndex };
  }

  /**
   * The row that stands for a position in the reading order.
   *
   * A step that spans files is selected at the file being read, not at the step: on a step
   * touching twenty files, highlighting the parent says almost nothing about where you are.
   */
  nodeForPosition(cohortIndex: number, layerIndex: number, path: string): Node | undefined {
    const cohort = this.host.active?.cohorts[cohortIndex];
    const layer = cohort?.layers[layerIndex];
    if (!cohort || !layer) return undefined;
    // With reviewed rows hidden there may be no row to select: the reading carries on without one.
    const session = this.host.active!;
    if (this.hidden(session, cohort.layers.flatMap((l) => l.hunkIds)) || this.hidden(session, layer.hunkIds)) {
      return undefined;
    }

    if (layer.paths.length > 1 && layer.paths.includes(path)) {
      return { type: 'layerFile', cohortIndex, layerIndex, cohort, layer, path };
    }
    return { type: 'layer', cohortIndex, layerIndex, cohort, layer };
  }
}

function layerId(cohort: Cohort, layer: Layer): string {
  return `co:${cohort.id}/la:${layer.id}`;
}

function fileId(cohort: Cohort, layer: Layer, path: string): string {
  return `${layerId(cohort, layer)}/f:${path}`;
}

/** True when every one of `hunkIds` is marked. */
function reviewed(session: Session | null, hunkIds: readonly string[]): boolean {
  return session !== null && hunkIds.length > 0 && hunkIds.every((id) => session.marks.has(id));
}

/** Ticked when every one of `hunkIds` is marked. */
function tick(session: Session | null, hunkIds: readonly string[]): vscode.TreeItemCheckboxState {
  return reviewed(session, hunkIds) ? vscode.TreeItemCheckboxState.Checked : vscode.TreeItemCheckboxState.Unchecked;
}

function notesOn(session: Session | null, hunkIds: readonly string[]): number {
  return session?.comments.filter((comment) => !comment.orphaned && hunkIds.includes(comment.hunkId)).length ?? 0;
}

/**
 * The word that says the last refresh brought something new into this row. Only a word in
 * the description: an icon would push the label out of line with its siblings, see the
 * cohort row.
 */
function changedNote(session: Session | null, hunkIds: readonly string[]): string {
  return session && hunkIds.some((id) => session.changed.has(id)) ? 'changed' : '';
}

/**
 * The words that say this row is a file the change removes, or generator output being read
 * in place (`jury.scaffolding.mode: inline`).
 *
 * Nothing else in the row would: a deletion carries the same file icon and the same hunk
 * count as an edit, and its title in the tree is the name of a file that is no longer there.
 */
function statusNote(session: { files: FileChange[] } | null, path: string): string {
  const file = session?.files.find((candidate) => candidate.path === path);
  return [
    file?.status === 'deleted' ? 'deleted' : '',
    file?.hunks.some((hunk) => hunk.generated) ? 'generated' : '',
  ]
    .filter(Boolean)
    .join(' · ');
}

/** "3 hunks", or "3 spans" on a trail, where nothing changed and a hunk is a range to read. */
function count(session: Session | null, n: number): string {
  const unit = session?.spec.kind === 'trail' ? 'span' : 'hunk';
  return `${n} ${unit}${n === 1 ? '' : 's'}`;
}

function directory(file: string): string {
  const dir = dirname(file);
  return dir === '.' ? '' : dir;
}

/**
 * Risk is not a diagnostic.
 *
 * A red error cross and a yellow warning triangle are what VS Code uses everywhere else to
 * say *this code is broken*, and a reviewer reading that tree would reasonably conclude the
 * extension had found errors. It has not: it is saying "read this one carefully". A flame,
 * in chart colours rather than problem colours, makes that claim instead.
 */
function riskIcon(risk: Risk): vscode.ThemeIcon | undefined {
  switch (risk) {
    case 'low':
      return undefined;
    case 'medium':
      return new vscode.ThemeIcon('flame', new vscode.ThemeColor('charts.yellow'));
    case 'high':
      return new vscode.ThemeIcon('flame', new vscode.ThemeColor('charts.red'));
  }
}
