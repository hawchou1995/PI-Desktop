/**
 * Decides whether one completed desktop-control operation may bring the main
 * window forward before its renderer event is delivered.
 *
 * Only a successful `session/open` that a plugin issued from a trusted user
 * gesture in its own UI qualifies. MCP callers, background plugin work, other
 * operations, and operations without a resolved session stay focus-neutral:
 * they still deliver their renderer event exactly as before.
 */
export type SessionOpenActivationInput = {
  operationId: string;
  source?: "mcp" | "plugin";
  userGesture?: boolean;
  selectSessionId?: string | null;
};

export type ControlRendererEvent = {
  reason: string;
  projectPath?: string | null;
  selectSessionId?: string;
};

export function shouldActivateSessionOpen(input: SessionOpenActivationInput): boolean {
  return (
    input.operationId === "session/open" &&
    input.source === "plugin" &&
    input.userGesture === true &&
    typeof input.selectSessionId === "string" &&
    input.selectSessionId.trim().length > 0
  );
}

/** How long a user-triggered reveal may wait before navigation continues alone. */
export const REVEAL_MAIN_WINDOW_TIMEOUT_MS = 5_000;

export type RevealDiagnosticOutcome = "not-activated" | "failed";

export type RevealableMainWindow = {
  isDestroyed(): boolean;
  isMinimized(): boolean;
  restore(): void;
  show(): void;
  focus(): void;
};

export type RevealMainWindowForUserActionInput<Window extends RevealableMainWindow> = {
  ensureWindow: () => Promise<unknown> | unknown;
  getMainWindow: () => Window | null | undefined;
  waitForRenderer: (window: Window, timeoutMs: number) => Promise<boolean> | boolean;
  timeoutMs?: number;
  now?: () => number;
};

type Settled<Value> = { settled: true; value: Value } | { settled: false };

/**
 * Resolve at `timeoutMs` as unsettled. A later result is ignored, including a
 * late rejection, so a timed-out reveal can never continue to show or focus.
 */
function settleWithin<Value>(
  run: () => Promise<Value> | Value,
  timeoutMs: number,
): Promise<Settled<Value>> {
  if (!(timeoutMs > 0)) return Promise.resolve({ settled: false });
  return new Promise<Settled<Value>>((resolve, reject) => {
    let finished = false;
    const timer = setTimeout(() => {
      if (finished) return;
      finished = true;
      resolve({ settled: false });
    }, timeoutMs);
    let work: Promise<Value>;
    try {
      work = Promise.resolve(run());
    } catch (error) {
      clearTimeout(timer);
      reject(error);
      return;
    }
    work.then(
      (value) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        resolve({ settled: true, value });
      },
      (error: unknown) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * Bring the main window to the foreground for a trusted user action with a
 * bounded wait for window creation and renderer readiness. After the deadline
 * the reveal returns false and does nothing later even if the renderer becomes
 * ready, so navigation can proceed without a delayed focus steal.
 */
export async function revealMainWindowForUserActionWithTimeout<Window extends RevealableMainWindow>(
  input: RevealMainWindowForUserActionInput<Window>,
): Promise<boolean> {
  const timeoutMs = input.timeoutMs ?? REVEAL_MAIN_WINDOW_TIMEOUT_MS;
  const now = input.now ?? Date.now;
  const deadline = now() + timeoutMs;
  const ensured = await settleWithin(input.ensureWindow, timeoutMs);
  if (!ensured.settled) return false;
  const window = input.getMainWindow();
  if (!window || window.isDestroyed()) return false;
  const remaining = deadline - now();
  if (remaining <= 0) return false;
  const ready = await settleWithin(
    () => input.waitForRenderer(window, remaining),
    remaining,
  );
  if (!ready.settled || ready.value !== true) return false;
  if (input.getMainWindow() !== window || window.isDestroyed()) return false;
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();
  return true;
}

export type DeliverControlRendererEventInput = {
  event: ControlRendererEvent | null;
  operationId: string;
  source?: "mcp" | "plugin";
  userGesture?: boolean;
  revealMainWindow: () => Promise<unknown> | unknown;
  send: (event: ControlRendererEvent) => void;
  onRevealDiagnostic?: (outcome: RevealDiagnosticOutcome, error?: unknown) => void;
};

function reportReveal(
  input: DeliverControlRendererEventInput,
  outcome: RevealDiagnosticOutcome,
  error?: unknown,
): void {
  try {
    input.onRevealDiagnostic?.(outcome, error);
  } catch {
    // Diagnostics must never block or duplicate the navigation event.
  }
}

/**
 * Reveal the main window before delivering an explicit session-open event,
 * then send that one event once. A reveal failure never duplicates or drops
 * the navigation event.
 */
export async function deliverControlRendererEvent(
  input: DeliverControlRendererEventInput,
): Promise<{ activated: boolean }> {
  if (!input.event) return { activated: false };
  const activate = shouldActivateSessionOpen({
    operationId: input.operationId,
    source: input.source,
    userGesture: input.userGesture,
    selectSessionId: input.event.selectSessionId,
  });
  let activated = false;
  if (activate) {
    try {
      const revealed = await input.revealMainWindow();
      if (revealed === true) {
        activated = true;
      } else {
        reportReveal(input, "not-activated");
      }
    } catch (error) {
      activated = false;
      reportReveal(input, "failed", error);
    }
  }
  input.send(input.event);
  return { activated };
}
