// Runs inside VS Code (scripts/vscode-smoke.ts).
const assert = require("node:assert/strict");
const vscode = require("vscode");

const ours = (uri) => vscode.languages.getDiagnostics(uri).filter((d) => d.source === "apiward");
async function until(what, label) {
  const limit = Date.now() + 30_000;
  for (;;) {
    const v = what();
    if (v) return v;
    if (Date.now() > limit) throw new Error(`timed out: ${label}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}
async function replace(doc, from, to) {
  const at = doc.getText().indexOf(from);
  assert.notEqual(at, -1);
  const edit = new vscode.WorkspaceEdit();
  edit.replace(doc.uri, new vscode.Range(doc.positionAt(at), doc.positionAt(at + from.length)), to);
  assert.ok(await vscode.workspace.applyEdit(edit));
}

/** VS Code lists its own actions too ("Fix", with AI), sometimes first. While it is busy, it can leave out ours, so this asks again. */
async function action(uri, range, title) {
  const limit = Date.now() + 10_000;
  for (;;) {
    const actions = await vscode.commands.executeCommand("vscode.executeCodeActionProvider", uri, range, vscode.CodeActionKind.QuickFix.value);
    const found = actions.find((a) => a.title === title);
    if (found) return found;
    assert.ok(Date.now() < limit, `"${title}" is offered, among: ${actions.map((a) => a.title).join(", ")}`);
    await new Promise((r) => setTimeout(r, 200));
  }
}

exports.run = async () => {
  const root = vscode.workspace.workspaceFolders[0].uri;
  const uri = vscode.Uri.joinPath(root, "openapi.yaml");
  const doc = await vscode.workspace.openTextDocument(uri);
  await vscode.window.showTextDocument(doc);
  await until(() => vscode.extensions.getExtension("apiward.apiward-vscode")?.isActive, "activated");

  await replace(doc, "description: OK", "descriptio: OK");
  const [found] = await until(() => ours(uri).length > 0 && ours(uri), "a mistake is shown");
  assert.equal(found.severity, vscode.DiagnosticSeverity.Error);
  assert.match(String(found.code?.value ?? found.code), /^oas3/);
  const fix = await action(uri, found.range, 'Rename to "description"');
  assert.ok(await vscode.workspace.applyEdit(fix.edit));
  assert.match(doc.getText(), /^ {10}description: OK$/m);
  await until(() => ours(uri).length === 0, "the quick fix clears it");

  const hovers = await vscode.commands.executeCommand("vscode.executeHoverProvider", uri, doc.positionAt(doc.getText().indexOf("schemas.yaml") + 2));
  assert.ok(hovers.some((h) => h.contents.some((c) => /Pet[^]*type: object/.test(c.value))), JSON.stringify(hovers));

  const [target] = await vscode.commands.executeCommand("vscode.executeDefinitionProvider", uri, doc.positionAt(doc.getText().indexOf("schemas.yaml") + 2));
  assert.equal(target.uri.toString(), vscode.Uri.joinPath(root, "schemas.yaml").toString());
  assert.equal(target.range.start.line, 1);

  await replace(doc, '"200"', '"201"');
  const [change] = await until(() => ours(uri).length > 0 && ours(uri), "a breaking change is shown");
  assert.equal(change.severity, vscode.DiagnosticSeverity.Warning);
  assert.match(change.message, /200[^]*Compared with main/);
  const waivers = vscode.Uri.joinPath(root, ".apiward/waivers.yaml");
  const accept = await action(uri, change.range, "Accept this breaking change in .apiward/waivers.yaml");
  assert.ok(await vscode.workspace.applyEdit(accept.edit));
  await vscode.commands.executeCommand(accept.command.command, ...accept.command.arguments);
  const editor = vscode.window.activeTextEditor;
  assert.equal(editor.document.uri.toString(), waivers.toString());
  await editor.document.save();
  await new Promise((r) => setTimeout(r, 1000));
  assert.equal(ours(uri).length, 1, "an empty reason accepts nothing");
  await editor.edit((e) => e.insert(editor.selection.active, "Intended"));
  assert.match(editor.document.getText(), /^ {2}reason: "Intended"$/m);
  await editor.document.save();
  await until(() => ours(uri).length === 0, "accepted once the reason is saved");
  await vscode.workspace.fs.delete(waivers);
  await until(() => ours(uri).length > 0, "shown again without the waiver");
  await replace(doc, '"201"', '"200"');
  await until(() => ours(uri).length === 0, "undoing it clears it");

  await vscode.commands.executeCommand("apiward.restart");
  await replace(doc, "description: OK", "descriptio: OK");
  await until(() => ours(uri).length > 0, "works after a restart");
};
