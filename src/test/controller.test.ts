import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import * as path from 'node:path';
import * as vm from 'node:vm';
import { TexpressoSession } from '../session';
import { MainDocuments } from '../main-document';
import { config, document, FakeProcess } from './helpers';

test('controller isolates old process exits, reloads root settings, and retains failure logs', async () => {
  const main = document('/work/main.tex', '\\begin{document}sample\\end{document}');
  const childDocument = document('/work/child.tex');
  const values: Record<string, unknown> = { ...config };
  const commands = new Map<string, () => unknown>();
  const contexts = new Map<string, unknown>();
  const listeners = new Map<string, (...args: unknown[]) => unknown>();
  const channels = new Map<string, { text: string; clear(): void; replace(text: string): void;
    append(text: string): void; appendLine(text: string): void; show(): void; dispose(): void }>();
  const children: FakeProcess[] = [];
  const launches: string[][] = [];
  const scopedReads: unknown[] = [];
  const errors: string[] = [];
  const disposable = { dispose() {} };
  const event = (name: string) => (listener: (...args: unknown[]) => unknown) => {
    listeners.set(name, listener);
    return disposable;
  };
  const editor = { document: main, selection: { active: { line: 0 } } };
  const api = {
    RelativePattern: class {},
    workspace: {
      textDocuments: [main, childDocument],
      createFileSystemWatcher() {
        return { onDidChange: () => disposable, onDidCreate: () => disposable,
          onDidDelete: () => disposable, dispose() {} };
      },
      getConfiguration(_section: string, scope: unknown) {
        scopedReads.push(scope);
        return { get(key: string, fallback: unknown) {
          return structuredClone(values[key] === undefined ? fallback : values[key]);
        } };
      },
      onDidChangeConfiguration: event('configuration'),
      onDidOpenTextDocument: event('open'), onDidCloseTextDocument: event('close'),
      onDidChangeTextDocument: event('change'),
      onWillRenameFiles: event('willRename'), onDidRenameFiles: event('rename'),
      async openTextDocument(uri: { fsPath: string }) {
        const opened = document(uri.fsPath, main.getText());
        this.textDocuments.push(opened);
        return opened;
      }
    },
    Uri: { file: (file: string) => ({ fsPath: file }) },
    window: {
      activeTextEditor: editor,
      createOutputChannel(name: string) {
        const channel = {
          text: '',
          clear() { this.text = ''; }, replace(text: string) { this.text = text; },
          append(text: string) { this.text += text; }, appendLine(text: string) { this.text += text + '\n'; },
          show() {}, dispose() {}
        };
        channels.set(name, channel);
        return channel;
      },
      onDidChangeActiveTextEditor: event('editor'),
      onDidChangeTextEditorSelection: event('selection'),
      onDidChangeActiveColorTheme: event('theme'),
      async showWarningMessage() { return 'Continue'; },
      async showInformationMessage() { return 'Restart'; },
      async showErrorMessage(message: string) { errors.push(message); }
    },
    commands: {
      registerCommand(name: string, handler: () => unknown) { commands.set(name, handler); return disposable; },
      async executeCommand(name: string, key: string, value: unknown) {
        assert.equal(name, 'setContext');
        contexts.set(key, value);
      }
    }
  };

  class TestSession extends TexpressoSession {
    constructor(...args: ConstructorParameters<typeof TexpressoSession>) {
      super(args[0], args[1], args[2], args[3], args[4], args[5], (_command, argv) => {
        launches.push([...argv]);
        const process = new FakeProcess();
        children.push(process);
        queueMicrotask(() => process.emit('spawn'));
        return process.asChild();
      }, args[7]);
    }
  }
  const extensionPath = path.join(__dirname, '../extension.js');
  const localRequire = createRequire(extensionPath);
  const exported: { activate?: (context: { subscriptions: unknown[]; extensionUri: { fsPath: string } }) => void; deactivate?: () => void } = {};
  vm.runInNewContext(readFileSync(extensionPath, 'utf8'), {
    exports: exported, module: { exports: exported }, process,
    require(name: string) {
      if (name === 'vscode') {
        return api;
      }
      if (name === './session') {
        return { TexpressoSession: TestSession };
      }
      if (name === './root-selection') {
        return { mainDocuments: () => new MainDocuments({
          async open(file: string) {
            const doc = api.workspace.textDocuments.find(doc => doc.fileName === file);
            if (!doc) { throw new Error('ENOENT'); }
            return doc;
          },
          async choose() { return undefined; }, recalled() { return undefined; }, remember() {}
        }) };
      }
      if (name === './controls') {
        return { PreviewControls: class { update() {} show() {} dispose() {} } };
      }
      return localRequire(name);
    }
  });
  exported.activate!({ subscriptions: [], extensionUri: { fsPath: path.resolve(__dirname, '../..') } });
  try {
    await Promise.all([commands.get('texpresso.startDocument')!(), commands.get('texpresso.startDocument')!()]);
    assert.equal(children.length, 1, 'only the latest concurrent start launches an engine');
    assert.equal(contexts.get('texpresso.running'), true);
    assert.equal(contexts.get('texpresso.inActiveEditor'), true);
    children[0].stdout.write('["input-file",2,"child.tex"]\n');
    await commands.get('texpresso.startDocument')!();
    children[1].stdout.write('["append-lines","out","new session output"]\n["flush"]\n');
    children[0].emit('close', null, 'SIGTERM');
    assert.equal(contexts.get('texpresso.running'), true);
    assert.equal(channels.get('TeXpresso')!.text, 'new session output\n');
    assert.equal(errors.length, 0);
    assert.deepEqual(children[1].commands.at(-1), ['synctex-forward', main.fileName, 1]);

    values.packageProvider = 'tectonic';
    // Restart must use the original root, even with an imported file active.
    editor.document = childDocument;
    listeners.get('configuration')!({
      affectsConfiguration: (key: string) => key === 'texpresso.packageProvider'
    });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(children.length, 3);
    assert.ok(launches[2].includes('-tectonic'));
    assert.equal(launches[2].at(-1), main.fileName);
    assert.ok(scopedReads.every(scope => scope === main.uri));

    await commands.get('texpresso.restart')!();
    assert.equal(launches[3].at(-1), main.fileName);
    assert.equal(children[2].killed, true);

    // VS Code disposes a root model no editor shows (e.g. one reached through
    // `% !TeX root`). The preview keeps running from the file on disk.
    (main as { isClosed: boolean }).isClosed = true;
    listeners.get('close')!(main);
    assert.equal(contexts.get('texpresso.running'), true, 'a disposed saved root keeps the preview');
    assert.equal(children[3].killed, false);
    assert.deepEqual(children[3].commands.at(-1)?.[0], 'close');
    (main as { isClosed: boolean }).isClosed = false;

    const moved = path.join(path.dirname(main.fileName), '..', 'moved work', 'main.tex');
    const files = [{ oldUri: { fsPath: path.dirname(main.fileName) }, newUri: { fsPath: path.dirname(moved) } }];
    let renameReady: Promise<void> | undefined;
    listeners.get('willRename')!({ files, waitUntil: (ready: Promise<void>) => { renameReady = ready; } });
    assert.ok(renameReady, 'rename waits for process shutdown');
    await renameReady;
    assert.ok(children[3].killed, 'old working directory released before rename');
    listeners.get('close')!(main);
    listeners.get('rename')!({ files });
    await new Promise<void>(resolve => setImmediate(resolve));
    assert.equal(launches[4].at(-1), moved, 'preview restarts at the moved root');
    assert.equal(contexts.get('texpresso.running'), true);

    children[4].stdout.write('["append-lines","out","failure details"]\n["flush"]\n');
    children[4].emit('close', 1, null);
    assert.equal(contexts.get('texpresso.running'), false);
    assert.equal(channels.get('TeXpresso')!.text, 'failure details\n');
    assert.equal(errors.length, 1);
  } finally {
    await exported.deactivate!();
  }
});
