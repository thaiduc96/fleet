// The part of xterm.js 5.5 (fleetd/web/vendor, loaded as plain scripts before app.js)
// that app.ts uses. The UMD bundles define these globals: Terminal, FitAddon, Unicode11Addon.

interface XtermDisposable { dispose(): void }

interface XtermTheme {
  background?: string; foreground?: string; cursor?: string; cursorAccent?: string;
  selectionBackground?: string;
}

interface XtermOptions {
  fontFamily?: string; fontSize?: number; lineHeight?: number; cursorBlink?: boolean;
  theme?: XtermTheme; scrollback?: number;
  /** The unicode11 addon uses a proposed API. */
  allowProposedApi?: boolean;
  /** Option+drag selects text even while the app tracks the mouse, as in iTerm. */
  macOptionClickForcesSelection?: boolean;
}

interface XtermAddon extends XtermDisposable { activate(terminal: Terminal): void }

declare class Terminal implements XtermDisposable {
  constructor(options?: XtermOptions);
  readonly cols: number;
  readonly rows: number;
  readonly textarea: HTMLTextAreaElement | undefined;
  readonly modes: { readonly applicationCursorKeysMode: boolean };
  readonly unicode: { activeVersion: string };
  open(parent: HTMLElement): void;
  write(data: string): void;
  /** Send `data` as if typed: scrolls to the prompt and fires onData. */
  input(data: string): void;
  reset(): void;
  focus(): void;
  loadAddon(addon: XtermAddon): void;
  onData(listener: (data: string) => void): XtermDisposable;
  onResize(listener: (size: { cols: number; rows: number }) => void): XtermDisposable;
  /** Return false to keep xterm.js from handling the key itself. */
  attachCustomKeyEventHandler(handler: (event: KeyboardEvent) => boolean): void;
  dispose(): void;
}

declare namespace FitAddon {
  class FitAddon implements XtermAddon {
    activate(terminal: Terminal): void;
    dispose(): void;
    /** Resize the terminal to fill its element. */
    fit(): void;
  }
}

declare namespace Unicode11Addon {
  class Unicode11Addon implements XtermAddon {
    activate(terminal: Terminal): void;
    dispose(): void;
  }
}
