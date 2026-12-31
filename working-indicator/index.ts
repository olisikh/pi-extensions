import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import type {
  AgentStartEvent,
  ExtensionAPI,
  ExtensionContext,
  MessageEndEvent,
  MessageUpdateEvent,
  SessionStartEvent,
  ToolExecutionEndEvent,
  ToolExecutionStartEvent,
  TurnEndEvent,
  TurnStartEvent,
} from "@earendil-works/pi-coding-agent";
import {
  PI_WORKING_COLOR_MODES,
  PI_WORKING_INDICATOR_TYPES,
  PI_WORKING_PHASES,
  type PiWorkingColorMode,
  type PiWorkingIndicatorType,
  type PiWorkingPhase,
} from "./lib/pi-constants.ts";
import type { PiForegroundTheme } from "./lib/pi-theme.ts";
import {
  CATPPUCCIN_MOCHA,
  CATPPUCCIN_MOCHA_PALETTE,
  PI_THEME_COLORS,
} from "./lib/pi-theme.ts";

const DEFAULT_SHIMMER_INTERVAL_MS = 200;
const DEFAULT_SPINNER_INTERVAL_MS = 120;
const TOKEN_COUNTER_INTERVAL_MS = 50;
const TOKEN_COUNTER_ANIMATION_MS = 3_000;
const TOKEN_DELTA_VISIBLE_MS = TOKEN_COUNTER_ANIMATION_MS + 1_000;
const PHRASE_INTERVAL_MS = 2_400;
const DEFAULT_COLOR_ROTATION_INTERVAL_MS = 2_500;
const STALL_TIMEOUT_MS = 3_000;
const CHARS_PER_TOKEN = 4;
const DEFAULT_COLOR = CATPPUCCIN_MOCHA.mauve;
const STALLED_COLOR = CATPPUCCIN_MOCHA.red;
const INPUT_ARROW = "↑";
const OUTPUT_ARROW = "↓";
const TIMER_ICON = "󰔟";
const PHRASES = [
  "Bamboozling",
  "Wrestling electrons",
  "Consulting vibes",
  "Untangling mom's spaghetti",
  "Convincing pixels",
  "Polishing goblins",
  "Performing tasteful wizardry",
  "Forming Voltron",
  "Consuming energon",
  "Running hamsters",
  "Questioning universe",
  "Sending hornets",
  "Tickling dragon",
  "Summoning Kraken",
  "Brewing potion",
  "Aligning stars",
  "Consulting magic 8-ball",
  "Negotiating with AI overlords",
  "Transmogrifying data",
  "Asking Calcifer",
  "Asking your mom",
  "Checking horoscope",
  "Blessing code",
  "Kissing frog",
  "Kicking asses",
  "Monadic mumbling",
  "Summoning implicits",
  "Politely asking Kubernetes",
  "Blaming DNS",
  "Reconciling reality",
  "Garbage collecting emotions",
  "Compiling excuses",
  "Rummaging the Nix store",
  "Rebuilding the universe",
  "Exorcising side effects",
  "Feeding hungry fibers",
  "Questioning type safety",
  "Acquiring distributed patience",
  "Deadlocking the universe",
  "Reticulating splines",
  "Rolling for intelligence",
  "Slamming exalted orbs",
  "Bricking a perfect ring",
  "Waiting for GTA VII",
  "Negotiating with the IND",
  "Paying eigen risico",
  "Surviving Dutch bureaucracy",
  "Calculating servicekosten",
  "Consulting the housing market",
  "Appeasing Calcifer",
  "Dispensing Churu",
  "Delegating to Calcifer",
  "Monitoring suspicious meowing",
  "Collecting cat telemetry",
  "Petting production",
  "Hallucinating responsibly",
  "Replacing middle management",
  "Achieving artificial stupidity",
  "Downloading more intelligence",
  "Overengineering the obvious",
  "Making questionable decisions",
  "Weaponizing procrastination",
  "Violating laws of physics",
  "Converting coffee into bugs",
  "Gaslighting the compiler",
  "Adding another abstraction",
  "Escaping tutorial hell",
  "Inventing new problems",
  "Doing absolutely something",
].map((line) => line + "...");

const SHIMMER_FRAMES = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];
const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
const GRADIENT_STEP = 3;
const GRADIENT_CYCLE_LENGTH = 8;
const RAINBOW_CYCLE_LENGTH = CATPPUCCIN_MOCHA_PALETTE.length * GRADIENT_STEP;
type IndicatorType = PiWorkingIndicatorType;
type ColorMode = PiWorkingColorMode;
type Phase = PiWorkingPhase;

type CounterAnimation = {
  target: number;
  startValue: number;
  startedAt: number;
};

type WorkingState = {
  phrase: string;
  phase: Phase;
  startedAt: number;
  thinkingStartedAt?: number;
  streamedChars: number;
  inputTokens: number;
  inputTokenDelta: number;
  inputTokenDeltaExpiresAt: number;
  displayedInputTokens: number;
  inputAnimation: CounterAnimation;
  outputTokens: number;
  outputTokenDelta: number;
  outputTokenDeltaExpiresAt: number;
  displayedOutputChars: number;
  outputAnimation: CounterAnimation;
  currentAssistantChars: number;
  currentTextBlockChars: number;
  assistantMessageActive: boolean;
  lastTokenAt: number;
  activeTools: number;
};

function randomPhrase(previous?: string): string {
  const choices = PHRASES.filter((phrase) => phrase !== previous);
  return choices[Math.floor(Math.random() * choices.length)] ?? PHRASES[0];
}

export type WorkingIndicatorConfig = {
  type: IndicatorType;
  defaultColor: string;
  rotateColors: ColorMode;
  colorRotationIntervalMs: number;
  shimmerIntervalMs: number;
  spinnerIntervalMs: number;
};

export function parseWorkingIndicatorConfig(
  settings: unknown,
): WorkingIndicatorConfig {
  const root =
    settings && typeof settings === "object" && !Array.isArray(settings)
      ? (settings as Record<string, unknown>)
      : {};
  const raw = root.workingIndicator;
  const config =
    raw && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : {};
  const color =
    typeof config.defaultColor === "string"
      ? config.defaultColor.trim().toLowerCase()
      : "";
  const positiveInteger = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isSafeInteger(value) && value > 0
      ? value
      : fallback;
  return {
    type:
      config.type === PI_WORKING_INDICATOR_TYPES.spinner
        ? PI_WORKING_INDICATOR_TYPES.spinner
        : PI_WORKING_INDICATOR_TYPES.shimmer,
    defaultColor: /^#[0-9a-f]{6}$/u.test(color) ? color : DEFAULT_COLOR,
    rotateColors:
      config.rotateColors === PI_WORKING_COLOR_MODES.rotate ||
      config.rotateColors === PI_WORKING_COLOR_MODES.rainbow
        ? config.rotateColors
        : PI_WORKING_COLOR_MODES.none,
    colorRotationIntervalMs: positiveInteger(
      config.colorRotationIntervalMs,
      DEFAULT_COLOR_ROTATION_INTERVAL_MS,
    ),
    shimmerIntervalMs: positiveInteger(
      config.shimmerIntervalMs,
      DEFAULT_SHIMMER_INTERVAL_MS,
    ),
    spinnerIntervalMs: positiveInteger(
      config.spinnerIntervalMs,
      DEFAULT_SPINNER_INTERVAL_MS,
    ),
  };
}

export function loadWorkingIndicatorConfig(
  path: string,
): WorkingIndicatorConfig {
  try {
    return parseWorkingIndicatorConfig(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return parseWorkingIndicatorConfig(undefined);
  }
}

type AssistantMessage = Extract<TurnEndEvent["message"], { role: "assistant" }>;

function textLength(
  content: string | readonly { type: string; text?: string }[] | undefined,
): number {
  if (content === undefined) return 0;
  if (typeof content === "string") return content.length;

  return content.reduce(
    (length: number, block: { type: string; text?: string }) =>
      block.type === "text" && typeof block.text === "string"
        ? length + block.text.length
        : length,
    0,
  );
}

function formatDuration(milliseconds: number): string {
  const seconds = Math.max(0, Math.floor(milliseconds / 1_000));
  const minutes = Math.floor(seconds / 60);
  return minutes > 0 ? `${minutes}m ${seconds % 60}s` : `${seconds}s`;
}

function formatCount(tokens: number): string {
  return Math.max(0, Math.round(tokens)).toLocaleString("en-US");
}

function formatTokenLine(arrow: string, tokens: number, delta = 0): string {
  const formattedDelta = delta > 0 ? ` +${formatCount(delta)}` : "";
  return `${arrow} ${formatCount(tokens)}${formattedDelta}`;
}

function advanceCounter(
  current: number,
  target: number,
  animation: CounterAnimation,
  now: number,
): number {
  if (current >= target) return current;
  if (animation.target !== target) {
    animation.target = target;
    animation.startValue = current;
    animation.startedAt = now;
  }

  const progress = Math.min(
    1,
    (now - animation.startedAt) / TOKEN_COUNTER_ANIMATION_MS,
  );
  return progress >= 1
    ? target
    : animation.startValue + (target - animation.startValue) * progress;
}

function advanceTokenCounters(state: WorkingState, now: number): boolean {
  const outputTarget = Math.max(
    state.streamedChars,
    state.outputTokens * CHARS_PER_TOKEN,
  );
  const nextInput = advanceCounter(
    state.displayedInputTokens,
    state.inputTokens,
    state.inputAnimation,
    now,
  );
  const nextOutput = advanceCounter(
    state.displayedOutputChars,
    outputTarget,
    state.outputAnimation,
    now,
  );
  const changed =
    nextInput !== state.displayedInputTokens ||
    nextOutput !== state.displayedOutputChars;
  state.displayedInputTokens = nextInput;
  state.displayedOutputChars = nextOutput;
  return changed;
}

function recordUsage(
  state: WorkingState,
  message: AssistantMessage,
  now: number,
): void {
  const output = message.usage.output;
  if (Number.isFinite(output) && output > 0) {
    state.outputTokens += output;
    state.outputTokenDelta = output;
    state.outputTokenDeltaExpiresAt = now + TOKEN_DELTA_VISIBLE_MS;
  }
}

function isStalled(state: WorkingState, now: number): boolean {
  return (
    state.lastTokenAt > 0 &&
    now - state.lastTokenAt >= STALL_TIMEOUT_MS &&
    state.phase !== PI_WORKING_PHASES.toolUse &&
    state.activeTools === 0
  );
}

function buildWorkingMessage(
  state: WorkingState,
  now: number,
  gradientOffset: number,
  activeColor: string,
  colorMode: ColorMode,
  theme: PiForegroundTheme,
): string {
  const stalled = isStalled(state, now);
  const details = [`${TIMER_ICON} ${formatDuration(now - state.startedAt)}`];

  const inputTokens = Math.round(state.displayedInputTokens);
  if (inputTokens > 0) {
    const inputDelta =
      now < state.inputTokenDeltaExpiresAt ? state.inputTokenDelta : 0;
    details.push(formatTokenLine(INPUT_ARROW, inputTokens, inputDelta));
  }

  const outputTokens = Math.round(state.displayedOutputChars / CHARS_PER_TOKEN);
  if (outputTokens > 0) {
    const outputDelta =
      now < state.outputTokenDeltaExpiresAt ? state.outputTokenDelta : 0;
    details.push(formatTokenLine(OUTPUT_ARROW, outputTokens, outputDelta));
  }

  if (stalled) {
    details.push("stalled");
  }

  const phrase = stalled
    ? paint(STALLED_COLOR, state.phrase)
    : gradientText(state.phrase, gradientOffset, activeColor, colorMode);
  const telemetryText = `· ${details.join(" · ")}`;
  const telemetry = theme.fg(PI_THEME_COLORS.dim, telemetryText);
  return `${phrase} ${telemetry}`;
}

export default function (pi: ExtensionAPI) {
  const config = loadWorkingIndicatorConfig(
    join(getAgentDir(), "settings.json"),
  );
  const INDICATOR_TYPE = config.type;
  const DEFAULT_COLOR_VALUE = config.defaultColor;
  const COLOR_MODE = config.rotateColors;
  const COLOR_ROTATION_INTERVAL_MS = config.colorRotationIntervalMs;
  const SHIMMER_INTERVAL_MS = config.shimmerIntervalMs;
  const SPINNER_INTERVAL_MS = config.spinnerIntervalMs;
  const ROTATION_COLORS = [
    DEFAULT_COLOR_VALUE,
    ...CATPPUCCIN_MOCHA_PALETTE.filter(
      (color) => color !== DEFAULT_COLOR_VALUE,
    ),
  ];
  let previousPhrase: string | undefined;
  let activeContext: ExtensionContext | undefined;
  let state: WorkingState | undefined;
  let refreshTimer: ReturnType<typeof setInterval> | undefined;
  let tokenTimer: ReturnType<typeof setInterval> | undefined;
  let phraseTimer: ReturnType<typeof setInterval> | undefined;
  let colorTimer: ReturnType<typeof setInterval> | undefined;
  let gradientTimer: ReturnType<typeof setInterval> | undefined;
  let colorIndex = 0;
  let activeColor = DEFAULT_COLOR_VALUE;
  let gradientOffset = 0;
  let dialogDepth = 0;
  let workingHiddenForDialog = false;

  const render = () => {
    if (!state || !activeContext) return;
    const theme = activeContext.ui.theme;
    activeContext.ui.setWorkingMessage(
      buildWorkingMessage(
        state,
        Date.now(),
        gradientOffset,
        activeColor,
        COLOR_MODE,
        theme,
      ),
    );
  };

  const stopRefreshTimer = () => {
    if (refreshTimer) clearInterval(refreshTimer);
    refreshTimer = undefined;
  };

  const applyIndicatorStyle = () => {
    if (!activeContext) return;
    const frames =
      INDICATOR_TYPE === PI_WORKING_INDICATOR_TYPES.shimmer
        ? SHIMMER_FRAMES
        : SPINNER_FRAMES;
    const indicatorFrames =
      COLOR_MODE === PI_WORKING_COLOR_MODES.rainbow
        ? Array.from(
            { length: frames.length * RAINBOW_CYCLE_LENGTH },
            (_, index) =>
              paint(
                paletteColor(
                  CATPPUCCIN_MOCHA_PALETTE,
                  index % RAINBOW_CYCLE_LENGTH,
                ),
                frames[index % frames.length] ?? "",
              ),
          )
        : frames.map((glyph) => paint(activeColor, glyph));
    activeContext.ui.setWorkingIndicator({
      frames: indicatorFrames,
      intervalMs:
        INDICATOR_TYPE === PI_WORKING_INDICATOR_TYPES.shimmer
          ? SHIMMER_INTERVAL_MS
          : SPINNER_INTERVAL_MS,
    });
  };

  const stopAnimationTimers = () => {
    if (tokenTimer) clearInterval(tokenTimer);
    if (phraseTimer) clearInterval(phraseTimer);
    if (colorTimer) clearInterval(colorTimer);
    if (gradientTimer) clearInterval(gradientTimer);
    tokenTimer = undefined;
    phraseTimer = undefined;
    colorTimer = undefined;
    gradientTimer = undefined;
  };

  const startAnimationTimers = () => {
    stopAnimationTimers();
    gradientOffset = 0;
    tokenTimer = setInterval(() => {
      if (state && advanceTokenCounters(state, Date.now())) render();
    }, TOKEN_COUNTER_INTERVAL_MS);
    gradientTimer = setInterval(() => {
      const cycleLength =
        COLOR_MODE === PI_WORKING_COLOR_MODES.rainbow
          ? RAINBOW_CYCLE_LENGTH
          : GRADIENT_CYCLE_LENGTH;
      gradientOffset = (gradientOffset + 1) % cycleLength;
      render();
    }, SHIMMER_INTERVAL_MS);
    phraseTimer = setInterval(() => {
      if (!state) return;
      state.phrase = randomPhrase(state.phrase);
      render();
    }, PHRASE_INTERVAL_MS);
    if (COLOR_MODE === PI_WORKING_COLOR_MODES.rotate) {
      colorTimer = setInterval(() => {
        colorIndex = (colorIndex + 1) % ROTATION_COLORS.length;
        activeColor = ROTATION_COLORS[colorIndex];
        applyIndicatorStyle();
        render();
      }, COLOR_ROTATION_INTERVAL_MS);
    }
  };

  const startRefreshTimer = () => {
    stopRefreshTimer();
    refreshTimer = setInterval(render, SHIMMER_INTERVAL_MS);
  };

  const enterDialog = () => {
    dialogDepth += 1;
    if (dialogDepth === 1 && state && activeContext) {
      workingHiddenForDialog = true;
      activeContext.ui.setWorkingVisible(false);
    }
  };

  const exitDialog = () => {
    dialogDepth = Math.max(0, dialogDepth - 1);
    if (dialogDepth !== 0 || !workingHiddenForDialog) return;

    workingHiddenForDialog = false;
    if (!activeContext) return;
    activeContext.ui.setWorkingVisible(true);
    applyIndicatorStyle();
    render();
  };

  const duringDialog = async <T>(operation: () => Promise<T>): Promise<T> => {
    enterDialog();
    try {
      return await operation();
    } finally {
      exitDialog();
    }
  };

  const wrapDialogUi = (ctx: ExtensionContext) => {
    if (ctx.mode !== "tui") return;

    const ui = ctx.ui;
    const select = ui.select.bind(ui);
    const confirm = ui.confirm.bind(ui);
    const input = ui.input.bind(ui);
    const editor = ui.editor.bind(ui);
    const custom = ui.custom.bind(ui);

    ui.select = ((...args: Parameters<typeof ui.select>) =>
      duringDialog(() => select(...args))) as typeof ui.select;
    ui.confirm = ((...args: Parameters<typeof ui.confirm>) =>
      duringDialog(() => confirm(...args))) as typeof ui.confirm;
    ui.input = ((...args: Parameters<typeof ui.input>) =>
      duringDialog(() => input(...args))) as typeof ui.input;
    ui.editor = ((...args: Parameters<typeof ui.editor>) =>
      duringDialog(() => editor(...args))) as typeof ui.editor;
    ui.custom = ((...args: Parameters<typeof ui.custom>) =>
      duringDialog(() => custom(...args))) as typeof ui.custom;
  };

  const beginRequest = (ctx: ExtensionContext) => {
    activeContext = ctx;
    stopRefreshTimer();

    const phrase = randomPhrase(previousPhrase);
    previousPhrase = phrase;
    state = {
      phrase,
      phase: PI_WORKING_PHASES.requesting,
      startedAt: Date.now(),
      streamedChars: 0,
      inputTokens: 0,
      inputTokenDelta: 0,
      inputTokenDeltaExpiresAt: 0,
      displayedInputTokens: 0,
      inputAnimation: { target: 0, startValue: 0, startedAt: 0 },
      outputTokens: 0,
      outputTokenDelta: 0,
      outputTokenDeltaExpiresAt: 0,
      displayedOutputChars: 0,
      outputAnimation: { target: 0, startValue: 0, startedAt: 0 },
      currentAssistantChars: 0,
      currentTextBlockChars: 0,
      assistantMessageActive: false,
      lastTokenAt: 0,
      activeTools: 0,
    };

    startAnimationTimers();
    startRefreshTimer();
    render();
  };

  const beginTurn = (ctx: ExtensionContext) => {
    activeContext = ctx;
    if (!state) {
      beginRequest(ctx);
      return;
    }

    state.phase =
      state.activeTools > 0
        ? PI_WORKING_PHASES.toolUse
        : PI_WORKING_PHASES.requesting;
    state.thinkingStartedAt = undefined;
    state.lastTokenAt = 0;
    state.currentAssistantChars = 0;
    state.currentTextBlockChars = 0;
    state.assistantMessageActive = false;
    render();
  };

  const finishRequest = () => {
    stopRefreshTimer();
    stopAnimationTimers();
    activeContext?.ui.setWorkingMessage();
    state = undefined;
    activeContext = undefined;
  };

  const addStreamedText = (length: number, now: number) => {
    if (!state || length <= 0) return;
    state.streamedChars += length;
    state.currentAssistantChars += length;
    state.currentTextBlockChars += length;
    state.lastTokenAt = now;
  };

  const handleMessageUpdate = (
    event: MessageUpdateEvent,
    ctx: ExtensionContext,
  ) => {
    activeContext = ctx;
    if (!state) beginRequest(ctx);

    const assistantEvent = event.assistantMessageEvent;
    if (!state) return;

    const now = Date.now();
    switch (assistantEvent.type) {
      case "thinking_start":
        state.phase = PI_WORKING_PHASES.thinking;
        state.thinkingStartedAt = now;
        state.lastTokenAt = 0;
        break;
      case "thinking_delta":
        state.phase = PI_WORKING_PHASES.thinking;
        state.thinkingStartedAt ??= now;
        break;
      case "thinking_end":
        if (state.phase === PI_WORKING_PHASES.thinking)
          state.phase = PI_WORKING_PHASES.requesting;
        state.thinkingStartedAt = undefined;
        break;
      case "text_start":
        if (!state.assistantMessageActive) {
          state.assistantMessageActive = true;
          state.currentAssistantChars = 0;
        }
        state.currentTextBlockChars = 0;
        state.phase = PI_WORKING_PHASES.responding;
        state.thinkingStartedAt = undefined;
        break;
      case "text_delta":
        state.phase = PI_WORKING_PHASES.responding;
        state.thinkingStartedAt = undefined;
        if (typeof assistantEvent.delta === "string") {
          addStreamedText(assistantEvent.delta.length, now);
        }
        break;
      case "text_end": {
        const finalTextLength = textLength(assistantEvent.content);
        const missing = Math.max(
          0,
          finalTextLength - state.currentTextBlockChars,
        );
        addStreamedText(missing, now);
        state.currentTextBlockChars = finalTextLength;
        break;
      }
      case "toolcall_start":
        state.phase = PI_WORKING_PHASES.toolUse;
        state.thinkingStartedAt = undefined;
        state.lastTokenAt = 0;
        break;
      case "done": {
        const finalTextLength = textLength(assistantEvent.message.content);
        const missing = Math.max(
          0,
          finalTextLength - state.currentAssistantChars,
        );
        addStreamedText(missing, now);
        state.currentTextBlockChars = 0;
        state.currentAssistantChars = 0;
        state.assistantMessageActive = false;
        state.thinkingStartedAt = undefined;
        state.phase =
          state.activeTools > 0
            ? PI_WORKING_PHASES.toolUse
            : PI_WORKING_PHASES.responding;
        break;
      }
      default:
        break;
    }

    render();
  };

  const handleToolStart = (ctx: ExtensionContext) => {
    activeContext = ctx;
    if (!state) beginRequest(ctx);
    if (!state) return;

    state.activeTools += 1;
    state.phase = PI_WORKING_PHASES.toolUse;
    state.lastTokenAt = 0;
    render();
  };

  const handleMessageEnd = (event: MessageEndEvent, ctx: ExtensionContext) => {
    activeContext = ctx;
    if (!state) return;
    const message = event.message;
    if (message.role !== "user" && message.role !== "toolResult") return;

    // Provider input usage includes replayed history. Estimate only text newly
    // introduced in this cycle, including answers returned by question tools.
    const input = textLength(message.content) / CHARS_PER_TOKEN;
    if (input <= 0) return;
    state.inputTokens += input;
    state.inputTokenDelta = input;
    state.inputTokenDeltaExpiresAt = Date.now() + TOKEN_DELTA_VISIBLE_MS;
    render();
  };

  const handleTurnEnd = (event: TurnEndEvent, ctx: ExtensionContext) => {
    activeContext = ctx;
    if (!state || event.message.role !== "assistant") return;
    recordUsage(state, event.message, Date.now());
    render();
  };

  const handleToolEnd = (ctx: ExtensionContext) => {
    activeContext = ctx;
    if (!state) return;

    state.activeTools = Math.max(0, state.activeTools - 1);
    if (state.activeTools === 0 && state.phase === PI_WORKING_PHASES.toolUse) {
      state.phase = PI_WORKING_PHASES.responding;
    }
    state.lastTokenAt = 0;
    render();
  };

  pi.on("session_start", (_event: SessionStartEvent, ctx: ExtensionContext) => {
    stopRefreshTimer();
    stopAnimationTimers();
    state = undefined;
    activeContext = ctx;
    dialogDepth = 0;
    workingHiddenForDialog = false;
    wrapDialogUi(ctx);
    colorIndex = 0;
    activeColor = DEFAULT_COLOR_VALUE;
    gradientOffset = 0;
    applyIndicatorStyle();
  });

  pi.on("agent_start", (_event: AgentStartEvent, ctx: ExtensionContext) => {
    // Retries and automatic continuations can start another low-level run
    // before the prompt cycle has concluded.
    if (state) beginTurn(ctx);
    else beginRequest(ctx);
  });
  pi.on("turn_start", (_event: TurnStartEvent, ctx: ExtensionContext) =>
    beginTurn(ctx),
  );
  pi.on("message_update", (event: MessageUpdateEvent, ctx: ExtensionContext) =>
    handleMessageUpdate(event, ctx),
  );
  pi.on("message_end", (event: MessageEndEvent, ctx: ExtensionContext) =>
    handleMessageEnd(event, ctx),
  );
  pi.on("turn_end", (event: TurnEndEvent, ctx: ExtensionContext) =>
    handleTurnEnd(event, ctx),
  );
  pi.on(
    "tool_execution_start",
    (_event: ToolExecutionStartEvent, ctx: ExtensionContext) =>
      handleToolStart(ctx),
  );
  pi.on(
    "tool_execution_end",
    (_event: ToolExecutionEndEvent, ctx: ExtensionContext) =>
      handleToolEnd(ctx),
  );
  pi.on("agent_settled", () => finishRequest());
  pi.on("session_shutdown", () => finishRequest());
}

function gradientText(
  text: string,
  offset: number,
  baseColor: string,
  colorMode: ColorMode,
): string {
  const colors = [baseColor, lighten(baseColor)];
  return [...text]
    .map((character, index) => {
      if (character === " ") return character;
      const color =
        colorMode === PI_WORKING_COLOR_MODES.rainbow
          ? paletteColor(CATPPUCCIN_MOCHA_PALETTE, index + offset)
          : colors[
              Math.floor((index + offset) / GRADIENT_STEP) % colors.length
            ];
      return paint(color, character);
    })
    .join("");
}

function paletteColor(colors: readonly string[], position: number): string {
  const palettePosition = position / GRADIENT_STEP;
  const index = Math.floor(palettePosition) % colors.length;
  const progress = palettePosition - Math.floor(palettePosition);
  return blend(colors[index], colors[(index + 1) % colors.length], progress);
}

function blend(first: string, second: string, progress: number): string {
  const firstRgb = rgb(first);
  const secondRgb = rgb(second);
  return `#${firstRgb
    .map((channel, index) =>
      Math.round(channel + (secondRgb[index] - channel) * progress)
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;
}

function lighten(hex: string): string {
  const channels = rgb(hex).map((channel) =>
    Math.round(channel + (255 - channel) * 0.35),
  );
  return `#${channels.map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}

// Pi theme helpers accept named tokens; arbitrary user colors and
// per-character gradients require this truecolor fallback.
function paint(hex: string, text: string): string {
  const [red, green, blue] = rgb(hex);
  return `\x1b[38;2;${red};${green};${blue}m${text}\x1b[39m`;
}

function rgb(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}
