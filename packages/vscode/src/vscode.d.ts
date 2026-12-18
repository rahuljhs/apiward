/** The part of the VS Code API the extension uses (no @types/vscode: ADR 0002). `npm run test:vscode` runs it in the real one. */
declare module "vscode" {
  export interface Disposable { dispose(): unknown }
  export class Uri {
    static parse(value: string, strict?: boolean): Uri;
    static file(path: string): Uri;
    readonly scheme: string;
    readonly path: string;
    readonly fsPath: string;
    toString(): string;
  }
  export class Position { constructor(line: number, character: number); readonly line: number; readonly character: number }
  export class Range { constructor(startLine: number, startCharacter: number, endLine: number, endCharacter: number); readonly start: Position; readonly end: Position }
  export class Location { constructor(uri: Uri, range: Range); readonly uri: Uri; readonly range: Range }
  export enum DiagnosticSeverity { Error = 0, Warning = 1, Information = 2, Hint = 3 }
  export class Diagnostic {
    constructor(range: Range, message: string, severity?: DiagnosticSeverity);
    readonly range: Range;
    readonly message: string;
    readonly severity: DiagnosticSeverity;
    source?: string;
    code?: string | number | { value: string | number; target: Uri };
  }
  export interface DiagnosticCollection extends Disposable { set(uri: Uri, diagnostics: readonly Diagnostic[]): void; clear(): void }
  export interface TextDocument { readonly uri: Uri; readonly languageId: string; readonly version: number; readonly isClosed: boolean; getText(): string }
  export interface LogOutputChannel extends Disposable { info(m: string): void; warn(m: string): void; error(m: string): void; show(preserveFocus?: boolean): void }
  export interface FileSystemWatcher extends Disposable { readonly onDidCreate: Event<Uri>; readonly onDidChange: Event<Uri>; readonly onDidDelete: Event<Uri> }
  export type Event<T> = (listener: (e: T) => unknown) => Disposable;
  export interface ExtensionContext { readonly subscriptions: Disposable[]; readonly extensionPath: string }
  export class MarkdownString { constructor(value: string) }
  export class Hover { constructor(contents: MarkdownString, range?: Range) }
  export class WorkspaceEdit { createFile(uri: Uri, options: { readonly ignoreIfExists: boolean }): void; replace(uri: Uri, range: Range, newText: string): void }
  export class CodeActionKind { static readonly QuickFix: CodeActionKind; readonly value: string; contains(other: CodeActionKind): boolean }
  export class CodeAction {
    constructor(title: string, kind: CodeActionKind);
    edit?: WorkspaceEdit;
    diagnostics?: Diagnostic[];
    isPreferred?: boolean;
    command?: { title: string; command: string; arguments: unknown[] };
  }
  export interface HoverProvider { provideHover(document: TextDocument, position: Position): Promise<Hover | undefined> }
  export interface CodeActionProvider {
    provideCodeActions(document: TextDocument, range: Range, context: { readonly only?: CodeActionKind; readonly diagnostics: readonly Diagnostic[] }): Promise<CodeAction[]>;
  }
  export interface DocumentFilter { readonly scheme?: string; readonly pattern?: string }
  export interface DefinitionProvider { provideDefinition(document: TextDocument, position: Position): Promise<Location | undefined> }
  export namespace languages {
    function createDiagnosticCollection(name: string): DiagnosticCollection;
    function registerHoverProvider(selector: DocumentFilter, provider: HoverProvider): Disposable;
    function registerCodeActionsProvider(selector: DocumentFilter, provider: CodeActionProvider, metadata: { readonly providedCodeActionKinds: readonly CodeActionKind[] }): Disposable;
    function registerDefinitionProvider(selector: DocumentFilter, provider: DefinitionProvider): Disposable;
  }
  export namespace commands { function registerCommand(id: string, run: (...args: any[]) => unknown): Disposable }
  export namespace window {
    function createOutputChannel(name: string, options: { log: true }): LogOutputChannel;
    function showTextDocument(document: TextDocument, options: { readonly selection: Range }): Promise<unknown>;
    function showInformationMessage(message: string): Promise<string | undefined>;
    function showErrorMessage(message: string, ...items: string[]): Promise<string | undefined>;
  }
  export namespace workspace {
    const isTrusted: boolean;
    const textDocuments: readonly TextDocument[];
    const onDidOpenTextDocument: Event<TextDocument>;
    const onDidCloseTextDocument: Event<TextDocument>;
    const onDidSaveTextDocument: Event<TextDocument>;
    const onDidChangeTextDocument: Event<{ readonly document: TextDocument; readonly contentChanges: readonly unknown[] }>;
    const onDidChangeConfiguration: Event<{ affectsConfiguration(section: string): boolean }>;
    const onDidGrantWorkspaceTrust: Event<void>;
    function openTextDocument(uri: Uri): Promise<TextDocument>;
    function createFileSystemWatcher(glob: string): FileSystemWatcher;
    function getConfiguration(section: string, scope?: Uri): { get<T>(key: string, fallback: T): T };
  }
}
