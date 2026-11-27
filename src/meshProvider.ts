import * as vscode from 'vscode';
import * as path from 'path';
import * as fs from 'fs';
import { MeshDocument } from './meshDocument';
import { disposeAll, getNonce } from './utils';

// Extension --> Webview
type ToWebviewMessage = { type: 'init' } | { type: 'update' } | { type: 'modelRefresh' };

// Webview --> Extension
type FromWebviewMessage =
  | { type: 'ready' }
  | { type: 'response'; requestId: number; body: unknown };

/**
 * provider for mesh viewers.
 */
export class MeshViewProvider implements vscode.CustomReadonlyEditorProvider<MeshDocument> {
  // register to subscriptions
  public static register(context: vscode.ExtensionContext): vscode.Disposable {
    const register = vscode.window.registerCustomEditorProvider(
      MeshViewProvider.viewType,
      new MeshViewProvider(context),
      {
        webviewOptions: {
          retainContextWhenHidden: true,
        },
        supportsMultipleEditorsPerDocument: false,
      }
    );
    return register;
  }

  // view type name
  private static readonly viewType = '3dpreview.viewer';

  // tracks all known webviews
  private readonly webviews = new WebviewCollection();

  constructor(private readonly _context: vscode.ExtensionContext) {}

  async openCustomDocument(
    uri: vscode.Uri,
    _openContext: vscode.CustomDocumentOpenContext,
    _token: vscode.CancellationToken
  ): Promise<MeshDocument> {
    const document = new MeshDocument(uri);
    const listeners: vscode.Disposable[] = [];

    listeners.push(
      document.onDidChangeDocument(() => {
        for (const webviewPanel of this.webviews.get(document.uri)) {
          this.postMessage(webviewPanel, { type: 'update' });
        }
      })
    );

    document.onDidDispose(() => disposeAll(listeners));

    return document;
  }

  async resolveCustomEditor(
    document: MeshDocument,
    webviewPanel: vscode.WebviewPanel,
    _token: vscode.CancellationToken
  ): Promise<void> {
    // add the webview to our internal set of active webviews
    this.webviews.add(document.uri, webviewPanel);

    // setup initial content for the webview
    webviewPanel.webview.options = {
      enableScripts: true,
    };
    webviewPanel.webview.html = this.getHtmlForWebview(webviewPanel.webview, document);

    webviewPanel.webview.onDidReceiveMessage((e) => {
      switch (e.type) {
        case 'ready':
          this.postMessage(webviewPanel, { type: 'init' });
          return;

        default:
          this.onMessage(document, e);
          return;
      }
    });

    if (
      document.uri.scheme == 'file' &&
      vscode.workspace.getConfiguration('3dpreview').get('hotReload', true)
    ) {
      // Watch the folder with Node rather than vscode.workspace.createFileSystemWatcher:
      // VS Code's watcher honours files.watcherExclude, and generated meshes usually live
      // in an excluded build folder. Watching the folder (not the file) also survives
      // tools that replace the file instead of rewriting it. Debounced so that a file
      // still being written is not loaded half-way.
      const dir = path.dirname(document.uri.fsPath);
      const base = path.basename(document.uri.fsPath).toLowerCase();
      let timer: NodeJS.Timeout | undefined;
      let watcher: fs.FSWatcher | undefined;
      try {
        watcher = fs.watch(dir, (_event, filename) => {
          if (filename && filename.toString().toLowerCase() !== base) {
            return;
          }
          clearTimeout(timer);
          timer = setTimeout(() => {
            if (fs.existsSync(document.uri.fsPath)) {
              this.postMessage(webviewPanel, { type: 'modelRefresh' });
            }
          }, 400);
        });
      } catch (e) {
        console.warn(`3dpreview: cannot watch ${dir}: ${e}`);
      }
      webviewPanel.onDidDispose(() => {
        clearTimeout(timer);
        watcher?.close();
      });
    }
  }

  private getMediaWebviewUri(webview: vscode.Webview, filePath: string): vscode.Uri {
    return webview.asWebviewUri(
      vscode.Uri.file(path.join(this._context.extensionPath, 'media', filePath))
    );
  }

  private getSettings(uri: vscode.Uri): string {
    const config = vscode.workspace.getConfiguration('3dpreview');
    const initialData = {
      fileToLoad: uri.toString(),
      hideControlsOnStart: config.get('hideControlsOnStart', false),
      backgroundColor: config.get('backgroundColor', '#0b1447'),
      pointMaxSize: config.get('pointMaxSize', 1.0),
      pointSize: config.get('pointSize', 0.01),
      showPoints: config.get('showPoints', false),
      pointSizeAttenuation: config.get('pointSizeAttenuation', true),
      showWireframe: config.get('showWireframe', false),
      wireframeWidth: config.get('wireframeWidth', 0.01),
      showMesh: config.get('showMesh', true),
      showGridHelper: config.get('showGridHelper', true),
      showAxesHelper: config.get('showAxesHelper', true),
      pointColor: config.get('pointColor', '#cc0000'),
      wireframeColor: config.get('wireframeColor', '#0000ff'),
      flatShading: config.get('flatShading', false),
      fogDensity: config.get('fogDensity', 0.01),
      lightIntensity: config.get('lightIntensity', 1.0),
      cameraControls: config.get('cameraControls', 'trackball'),
      upAxis: config.get('upAxis', '+Y'),
      measureUnit: config.get('measureUnit', 'mm'),
      measureSnap: config.get('measureSnap', true),
      showSize: config.get('showSize', false),
      showDimensions: config.get('showDimensions', false),
      dimensionColor: config.get('dimensionColor', '#4fc3f7'),
      projection: config.get('projection', 'perspective'),
      initialView: config.get('initialView', 'auto'),
    };
    return `<meta id="vscode-3dviewer-data" data-settings="${JSON.stringify(initialData).replace(
      /"/g,
      '&quot;'
    )}">`;
  }

  /**
   * get the static HTML used in our webviews.
   */
  private getHtmlForWebview(webview: vscode.Webview, document: MeshDocument): string {
    const fileToLoad =
      document.uri.scheme === 'file'
        ? webview.asWebviewUri(vscode.Uri.file(document.uri.fsPath))
        : document.uri;

    const scriptUri = this.getMediaWebviewUri(webview, 'viewer.js');
    const threeUri = this.getMediaWebviewUri(webview, 'three/three.module.min.js');
    const styleUri = this.getMediaWebviewUri(webview, 'viewer.css');
    const mediaUri = this.getMediaWebviewUri(webview, '');
    const nonce = getNonce();

    // prettier-ignore
    return `
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="UTF-8">
        <meta http-equiv="Content-Security-Policy" content="default-src ${webview.cspSource} 'self' 'unsafe-eval' blob: data:; img-src ${webview.cspSource} 'self' 'unsafe-eval' blob: data:; style-src ${webview.cspSource} 'unsafe-inline' blob: data:; script-src ${webview.cspSource} 'self' 'unsafe-inline' blob: data:;">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">

        <base href="${mediaUri}/">
        <link href="${styleUri}" rel="stylesheet" />
        ${this.getSettings(fileToLoad)}

        <title>3D Mesh Viewer Light</title>
      </head>
      <body>
        <script nonce="${nonce}" type="importmap">
          {
            "imports": {
              "three": "${threeUri}"
            }
          }
        </script>
        <script nonce="${nonce}" type="module" src="${scriptUri}"></script>
      </body>
      </html>`;
  }

  private readonly _callbacks = new Map<number, (response: unknown) => void>();

  private postMessage(panel: vscode.WebviewPanel, message: ToWebviewMessage): void {
    panel.webview.postMessage(message);
  }

  private onMessage(document: MeshDocument, message: FromWebviewMessage): void {
    switch (message.type) {
      case 'response': {
        const callback = this._callbacks.get(message.requestId);
        callback?.(message.body);
        return;
      }
    }
  }
}

class WebviewCollection {
  private readonly _webviews = new Set<{
    readonly resource: string;
    readonly webviewPanel: vscode.WebviewPanel;
  }>();

  /**
   * Get all known webviews for a given uri.
   */
  public *get(uri: vscode.Uri): Iterable<vscode.WebviewPanel> {
    const key = uri.toString();
    for (const entry of this._webviews) {
      if (entry.resource === key) {
        yield entry.webviewPanel;
      }
    }
  }

  /**
   * Add a new webview to the collection.
   */
  public add(uri: vscode.Uri, webviewPanel: vscode.WebviewPanel) {
    const entry = { resource: uri.toString(), webviewPanel };
    this._webviews.add(entry);

    webviewPanel.onDidDispose(() => {
      this._webviews.delete(entry);
    });
  }
}
