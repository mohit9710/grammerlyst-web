"use client";

import {
  Suspense,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type FormEvent,
  type ReactNode,
} from "react";
import Link from "next/link";
import { useRouter, useSearchParams } from "next/navigation";
import {
  ArrowLeft,
  ArrowRight,
  AudioLines,
  Check,
  Clock,
  Crown,
  Flag,
  Keyboard,
  Lightbulb,
  MessagesSquare,
  Mic,
  MicOff,
  Play,
  RotateCcw,
  SendHorizontal,
  Sparkles,
  Square,
  Target,
  TriangleAlert,
  Volume2,
  VolumeX,
  WandSparkles,
  WifiOff,
  X,
  type LucideIcon,
} from "lucide-react";

import Navbar from "@/components/Navbar";
import { chatbotService } from "@/services/chatbotService";
import { saveAttempt } from "@/services/reportAnalysis";

import "./roleplay.css";

// ============================================
// TYPES
// ============================================

type VoiceType = "professional" | "calm" | "formal" | "neutral";
type Phase = "idle" | "listening" | "thinking" | "speaking";
type Connection = "connecting" | "online" | "offline";
type InputVia = "voice" | "text";

interface Correction {
  fixed: string | null;
  explanation: string | null;
}

interface Message {
  id: string;
  role: "user" | "bot";
  content: string;
  via?: InputVia;
  streaming?: boolean;
  /** user message: feedback for it has arrived */
  reviewed?: boolean;
  correction?: Correction;
  /** bot message: the reply failed */
  error?: string;
}

interface Role {
  title: string;
  scenario: string;
  instruction: string;
  avatar: string;
  voiceType: VoiceType;
}

interface PendingReply {
  userId: string;
  botId: string;
  text: string;
  streamed: string;
}

interface SocketEvent {
  type?: string;
  content?: unknown;
  data?: unknown;
  message?: unknown;
  detail?: unknown;
}

// Minimal Web Speech API typings (not shipped in lib.dom)
interface SRAlternative {
  transcript: string;
}
interface SRResult {
  readonly length: number;
  readonly isFinal: boolean;
  [index: number]: SRAlternative;
}
interface SRResultEvent {
  readonly resultIndex: number;
  readonly results: { readonly length: number; [index: number]: SRResult };
}
interface SRErrorEvent {
  readonly error: string;
}
interface SRInstance {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  maxAlternatives: number;
  onresult: ((e: SRResultEvent) => void) | null;
  onerror: ((e: SRErrorEvent) => void) | null;
  onend: (() => void) | null;
  start(): void;
  stop(): void;
  abort(): void;
}
type SRConstructor = new () => SRInstance;

// ============================================
// CONSTANTS
// ============================================

const REPLY_TIMEOUT_MS = 45_000;
const BAR_COUNT = 28;
const HALF_BARS = BAR_COUNT / 2;

const VOICE_PROFILE: Record<VoiceType, { rate: number; pitch: number }> = {
  professional: { rate: 0.92, pitch: 0.9 },
  formal: { rate: 0.9, pitch: 0.88 },
  calm: { rate: 0.85, pitch: 0.8 },
  neutral: { rate: 0.96, pitch: 1 },
};

const HELPER_PHRASES = [
  "Could you repeat that, please?",
  "Could you speak a little slower?",
  "What does that word mean?",
  "Let me think about that for a second.",
];

const MIC_BLOCKED_MSG =
  "Microphone access is blocked. Allow it from the icon in your browser's address bar, then try again.";

// built with the constructor so the ES2017 target accepts the unicode escapes
const EMOJI_RE = new RegExp("[\\p{Extended_Pictographic}\\u{FE0F}\\u{200D}]", "gu");

// distance of each waveform bar from the orb → drives colour fade + ripple timing
const BARS = Array.from({ length: BAR_COUNT }, (_, i) => {
  const d = i < HALF_BARS ? HALF_BARS - 1 - i : i - HALF_BARS;
  return {
    i,
    d,
    peak: 0.3 + ((i * 47) % 55) / 100,
    delay: ((d * 0.07) % 0.9).toFixed(2),
  };
});

// fftSize 256 → 128 frequency bins
const FREQ_DATA = new Uint8Array(128);

const PHASE_DOT: Record<Phase, string> = {
  idle: "bg-emerald-400",
  listening: "bg-cyan-400",
  thinking: "bg-violet-400",
  speaking: "bg-indigo-400",
};

const ORB_SKIN: Record<Phase, string> = {
  idle:
    "bg-gradient-to-br from-blue-600 to-cyan-500 text-white shadow-[inset_0_1px_0_rgba(255,255,255,0.25),0_18px_50px_-10px_rgba(37,99,235,0.75)] hover:scale-[1.05]",
  listening:
    "scale-110 bg-gradient-to-br from-cyan-300 to-emerald-300 text-slate-950 shadow-[0_0_70px_8px_rgba(34,211,238,0.5)]",
  thinking:
    "bg-gradient-to-br from-violet-600/80 to-indigo-700/80 text-violet-100 shadow-[0_18px_50px_-10px_rgba(139,92,246,0.6)]",
  speaking:
    "bg-gradient-to-br from-indigo-500 to-violet-600 text-white shadow-[0_18px_60px_-8px_rgba(99,102,241,0.8)]",
};

const RING_SKIN: Record<Phase, string> = {
  idle: "border border-blue-400/30",
  listening: "border border-cyan-300/40 bg-cyan-300/[0.06]",
  thinking: "border border-violet-400/15",
  speaking: "border border-indigo-400/50",
};

// ============================================
// HELPERS
// ============================================

const uid = () =>
  Math.random().toString(36).slice(2, 9) + Date.now().toString(36);

const countWords = (s: string) =>
  s.trim().split(/\s+/).filter(Boolean).length;

const formatClock = (ms: number) => {
  const total = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

const subscribeNoop = () => () => {};

function getRecognitionCtor(): SRConstructor | null {
  if (typeof window === "undefined") return null;
  const w = window as unknown as {
    SpeechRecognition?: SRConstructor;
    webkitSpeechRecognition?: SRConstructor;
  };
  return w.SpeechRecognition ?? w.webkitSpeechRecognition ?? null;
}

/** Pull the (possibly still incomplete) "reply" field out of a streamed JSON string. */
function extractReply(streamed: string): string {
  const text = streamed.trimStart().replace(/^```(?:json)?\s*/i, "");

  // backend streamed plain text rather than JSON
  if (text && !text.startsWith("{")) return text;

  try {
    const parsed = JSON.parse(text);
    if (typeof parsed?.reply === "string") return parsed.reply;
  } catch {
    // still streaming – fall through to partial match
  }

  const match = text.match(/"reply"\s*:\s*"((?:[^"\\]|\\.)*)/);
  if (!match) return "";

  let body = match[1];
  const trailingSlashes = body.match(/\\+$/)?.[0].length ?? 0;
  if (trailingSlashes % 2 === 1) body = body.slice(0, -1);

  try {
    return JSON.parse(`"${body}"`);
  } catch {
    return body.replace(/\\n/g, "\n").replace(/\\"/g, '"');
  }
}

function parseFinal(
  data: unknown
): { reply?: unknown; correction?: Correction | null } | null {
  if (!data) return null;
  if (typeof data === "object") return data as { reply?: unknown };
  if (typeof data !== "string") return null;
  try {
    return JSON.parse(data.replace(/^```(?:json)?\s*|\s*```$/gi, ""));
  } catch {
    return null;
  }
}

/** Chrome cuts long utterances off – speak sentence-sized chunks instead. */
function splitForSpeech(text: string): string[] {
  const sentences = text.match(/[^.!?]+[.!?]+["')\]]*\s*|[^.!?]+$/g) ?? [text];
  const chunks: string[] = [];
  let buffer = "";

  for (const sentence of sentences) {
    if (buffer && (buffer + sentence).length > 180) {
      chunks.push(buffer.trim());
      buffer = sentence;
    } else {
      buffer += sentence;
    }
  }

  if (buffer.trim()) chunks.push(buffer.trim());
  return chunks;
}

async function persistAttempt(
  roleTitle: string,
  userText: string,
  reply: string,
  correction?: Correction
) {
  const token = localStorage.getItem("access_token");
  if (!token) return;

  try {
    await saveAttempt(token, {
      exercise_type: "roleplay",
      question: roleTitle,
      user_answer: userText,
      corrected_answer: correction?.fixed || userText,
      ai_feedback: correction?.explanation || reply,
      accuracy_score: 85,
      grammar_score: correction?.fixed ? 95 : 80,
      vocabulary_score: 78,
      confidence_score: 82,
      xp_earned: 15,
      duration_seconds: 60,
    });
  } catch (err) {
    console.log("Failed to save roleplay attempt", err);
  }
}

// ============================================
// MAIN PAGE
// ============================================

export default function Page() {
  return (
    <Suspense
      fallback={
        <div className="flex min-h-screen items-center justify-center bg-[#050816] text-slate-400">
          <div className="flex items-center gap-3">
            <span className="flex gap-1">
              <span className="rp-dot h-2 w-2 rounded-full bg-cyan-400" />
              <span className="rp-dot h-2 w-2 rounded-full bg-cyan-400" />
              <span className="rp-dot h-2 w-2 rounded-full bg-cyan-400" />
            </span>
            Setting the scene…
          </div>
        </div>
      }
    >
      <RoleplayChat />
    </Suspense>
  );
}

// ============================================
// CHAT COMPONENT
// ============================================

function RoleplayChat() {
  const router = useRouter();
  const searchParams = useSearchParams();

  const role = useMemo<Role>(() => {
    const voice = searchParams.get("voiceType");
    return {
      title: searchParams.get("title") || "AI Tutor",
      scenario:
        searchParams.get("scenario") || "Practice speaking English naturally.",
      instruction:
        searchParams.get("instruction") || "Speak confidently and naturally.",
      avatar: searchParams.get("avatar") || "🎭",
      voiceType:
        voice && voice in VOICE_PROFILE ? (voice as VoiceType) : "neutral",
    };
  }, [searchParams]);

  const speechSupported = useSyncExternalStore(
    subscribeNoop,
    () => getRecognitionCtor() !== null,
    () => true
  );

  // ---------- state ----------
  const [started, setStarted] = useState(false);
  const [sessionStart, setSessionStart] = useState<number | null>(null);
  const [endedAt, setEndedAt] = useState<number | null>(null);
  const [messages, setMessages] = useState<Message[]>([]);
  const [input, setInput] = useState("");
  const [mode, setMode] = useState<InputVia>("voice");
  const [holding, setHolding] = useState(false);
  const [listening, setListening] = useState(false);
  const [liveText, setLiveText] = useState("");
  const [isProcessing, setIsProcessing] = useState(false);
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [muted, setMuted] = useState(false);
  const [connection, setConnection] = useState<Connection>("connecting");
  const [micError, setMicError] = useState<string | null>(null);
  const [limitReached, setLimitReached] = useState(false);
  const [showSummary, setShowSummary] = useState(false);
  const [toast, setToast] = useState<{ id: number; text: string } | null>(null);
  const [shakeKey, setShakeKey] = useState(0);

  const inputMode: InputVia = speechSupported ? mode : "text";

  // ---------- refs (read inside long-lived listeners) ----------
  const roleRef = useRef(role);
  const startedRef = useRef(false);
  const limitRef = useRef(false);
  const summaryOpenRef = useRef(false);
  const mutedRef = useRef(false);
  const isProcessingRef = useRef(false);

  const socketRef = useRef<WebSocket | null>(null);
  const pendingRef = useRef<PendingReply | null>(null);
  const replyTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const greetTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  const voicesRef = useRef<SpeechSynthesisVoice[]>([]);
  const speakTokenRef = useRef(0);

  const recognitionRef = useRef<SRInstance | null>(null);
  const holdingRef = useRef(false);
  const holdStartRef = useRef(0);
  const heldMsRef = useRef(0);
  const committedRef = useRef("");
  const transcriptRef = useRef("");
  const cancelledRef = useRef(false);
  const micBlockedRef = useRef(false);
  const finalizedRef = useRef(true);
  const finalizeTimerRef = useRef<ReturnType<typeof setTimeout>>(undefined);

  const streamRef = useRef<MediaStream | null>(null);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const sourceRef = useRef<MediaStreamAudioSourceNode | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);

  const orbRef = useRef<HTMLDivElement>(null);
  const barsRef = useRef<HTMLDivElement>(null);
  const timerRef = useRef<HTMLSpanElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const stickToBottomRef = useRef(true);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    roleRef.current = role;
  }, [role]);

  // ============================================
  // AUTH GUARD
  // ============================================

  useEffect(() => {
    if (!localStorage.getItem("access_token")) {
      router.replace("/auth/login");
    }
  }, [router]);

  // ============================================
  // SMALL HELPERS
  // ============================================

  const showToast = useCallback((text: string) => {
    clearTimeout(toastTimerRef.current);
    setToast({ id: Date.now(), text });
    toastTimerRef.current = setTimeout(() => setToast(null), 2600);
  }, []);

  const setProcessing = useCallback((value: boolean) => {
    isProcessingRef.current = value;
    setIsProcessing(value);
  }, []);

  // ============================================
  // TEXT TO SPEECH
  // ============================================

  useEffect(() => {
    if (!("speechSynthesis" in window)) return;
    const synth = window.speechSynthesis;
    const load = () => {
      voicesRef.current = synth.getVoices();
    };
    load();
    synth.addEventListener("voiceschanged", load);
    return () => synth.removeEventListener("voiceschanged", load);
  }, []);

  const stopSpeaking = useCallback(() => {
    speakTokenRef.current++;
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
    setSpeakingId(null);
  }, []);

  const speak = useCallback((text: string, messageId: string) => {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return;

    const synth = window.speechSynthesis;
    const token = ++speakTokenRef.current;
    synth.cancel();

    if (mutedRef.current) {
      setSpeakingId(null);
      return;
    }

    const clean = text.replace(EMOJI_RE, "").replace(/\s+/g, " ").trim();
    if (!clean) {
      setSpeakingId(null);
      return;
    }

    const voices = voicesRef.current.length
      ? voicesRef.current
      : synth.getVoices();

    const voice =
      voices.find((v) => v.lang === "en-IN") ||
      voices.find((v) => v.lang === "en-US") ||
      voices.find((v) => v.lang.startsWith("en"));

    const profile =
      VOICE_PROFILE[roleRef.current.voiceType] ?? VOICE_PROFILE.neutral;

    const chunks = splitForSpeech(clean);
    setSpeakingId(messageId);

    chunks.forEach((chunk, index) => {
      const utterance = new SpeechSynthesisUtterance(chunk);
      if (voice) {
        utterance.voice = voice;
        utterance.lang = voice.lang;
      } else {
        utterance.lang = "en-US";
      }
      utterance.rate = profile.rate;
      utterance.pitch = profile.pitch;

      if (index === chunks.length - 1) {
        const done = () => {
          if (speakTokenRef.current === token) setSpeakingId(null);
        };
        utterance.onend = done;
        utterance.onerror = done;
      }

      synth.speak(utterance);
    });
  }, []);

  // ============================================
  // SOCKET: REPLY HANDLING
  // ============================================

  const failPending = useCallback(
    (reason: string) => {
      const pending = pendingRef.current;
      if (!pending) return;

      pendingRef.current = null;
      clearTimeout(replyTimerRef.current);

      setMessages((prev) =>
        prev.map((m) =>
          m.id === pending.botId
            ? { ...m, streaming: false, content: "", error: reason }
            : m
        )
      );
      setProcessing(false);
    },
    [setProcessing]
  );

  const handleSocketMessage = useCallback(
    (raw: unknown) => {
      if (typeof raw !== "string") return;

      let data: SocketEvent;
      try {
        data = JSON.parse(raw);
      } catch {
        return;
      }

      const pending = pendingRef.current;

      // ---------- streaming ----------
      if (data.type === "chunk") {
        if (!pending || typeof data.content !== "string") return;

        pending.streamed += data.content;
        const partial = extractReply(pending.streamed);
        if (!partial) return;

        setMessages((prev) =>
          prev.map((m) =>
            m.id === pending.botId ? { ...m, content: partial } : m
          )
        );
        return;
      }

      // ---------- final ----------
      if (data.type === "done") {
        if (!pending) return;

        pendingRef.current = null;
        clearTimeout(replyTimerRef.current);

        const parsed = parseFinal(data.data);
        const reply =
          (typeof parsed?.reply === "string" && parsed.reply.trim()) ||
          extractReply(pending.streamed).trim() ||
          "Sorry, I didn't understand. Could you say that again?";

        const correction =
          parsed?.correction &&
          (parsed.correction.fixed || parsed.correction.explanation)
            ? {
                fixed: parsed.correction.fixed ?? null,
                explanation: parsed.correction.explanation ?? null,
              }
            : undefined;

        setMessages((prev) =>
          prev.map((m) => {
            if (m.id === pending.botId) {
              return { ...m, content: reply, streaming: false };
            }
            if (m.id === pending.userId) {
              return { ...m, reviewed: true, correction };
            }
            return m;
          })
        );

        setProcessing(false);
        speak(reply, pending.botId);
        void persistAttempt(
          roleRef.current.title,
          pending.text,
          reply,
          correction
        );
        return;
      }

      // ---------- plan limit ----------
      if (data.type === "limit_reached") {
        if (pending) {
          pendingRef.current = null;
          clearTimeout(replyTimerRef.current);
          setMessages((prev) => prev.filter((m) => m.id !== pending.botId));
        }
        setProcessing(false);
        limitRef.current = true;
        setLimitReached(true);
        return;
      }

      if (data.type === "error") {
        const reason =
          typeof data.message === "string"
            ? data.message
            : typeof data.detail === "string"
              ? data.detail
              : "Something went wrong. Please try again.";
        failPending(reason);
      }
    },
    [failPending, setProcessing, speak]
  );

  // ============================================
  // SOCKET: CONNECTION (+ auto reconnect)
  // ============================================

  useEffect(() => {
    let disposed = false;
    let attempt = 0;
    let retryTimer: ReturnType<typeof setTimeout> | undefined;

    const connect = () => {
      let socket: WebSocket;
      try {
        socket = chatbotService.createRoleplaySocket();
      } catch {
        setConnection("offline");
        return;
      }

      socketRef.current = socket;
      setConnection("connecting");

      socket.onopen = () => {
        attempt = 0;
        setConnection("online");
      };

      socket.onmessage = (event) => handleSocketMessage(event.data);

      socket.onclose = () => {
        if (socketRef.current === socket) socketRef.current = null;
        if (disposed) return;

        setConnection("offline");
        failPending("Connection lost before the reply arrived.");
        retryTimer = setTimeout(connect, Math.min(1000 * 2 ** attempt++, 10_000));
      };
    };

    connect();

    return () => {
      disposed = true;
      clearTimeout(retryTimer);
      socketRef.current?.close();
      socketRef.current = null;
    };
  }, [handleSocketMessage, failPending]);

  // ============================================
  // SEND
  // ============================================

  const sendText = useCallback(
    (raw: string, via: InputVia): boolean => {
      const text = raw.replace(/\s+/g, " ").trim();
      if (!text) return false;

      if (limitRef.current) {
        setLimitReached(true);
        return false;
      }

      if (isProcessingRef.current) {
        showToast(`Hang on — ${roleRef.current.title} is still replying`);
        return false;
      }

      const socket = socketRef.current;
      if (!socket || socket.readyState !== WebSocket.OPEN) {
        showToast("Reconnecting… try again in a moment");
        return false;
      }

      stopSpeaking();

      const userId = uid();
      const botId = uid();
      pendingRef.current = { userId, botId, text, streamed: "" };
      stickToBottomRef.current = true;

      setMessages((prev) => [
        ...prev,
        { id: userId, role: "user", content: text, via },
        { id: botId, role: "bot", content: "", streaming: true },
      ]);
      setProcessing(true);

      try {
        socket.send(
          JSON.stringify({
            role_title: roleRef.current.title,
            user_input: text,
          })
        );
      } catch {
        failPending("Your message couldn't be sent.");
        return true;
      }

      clearTimeout(replyTimerRef.current);
      replyTimerRef.current = setTimeout(
        () => failPending("No reply came back in time."),
        REPLY_TIMEOUT_MS
      );

      return true;
    },
    [failPending, setProcessing, showToast, stopSpeaking]
  );

  const retryReply = (botId: string) => {
    const index = messages.findIndex((m) => m.id === botId);
    const userMessage = messages[index - 1];
    if (!userMessage || userMessage.role !== "user") return;

    setMessages((prev) =>
      prev.filter((m) => m.id !== botId && m.id !== userMessage.id)
    );
    sendText(userMessage.content, userMessage.via ?? "text");
  };

  const submitText = (e: FormEvent) => {
    e.preventDefault();
    if (sendText(input, "text")) setInput("");
  };

  // ============================================
  // MIC LEVEL METER (visual only – writes to DOM, no re-renders)
  // ============================================

  const stopMeter = useCallback(() => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;

    sourceRef.current?.disconnect();
    sourceRef.current = null;
    analyserRef.current = null;

    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;

    orbRef.current?.style.setProperty("--lvl", "0");
    barsRef.current
      ?.querySelectorAll<HTMLElement>(".rp-bar")
      .forEach((bar) => {
        bar.style.transform = "";
      });
  }, []);

  const startMeter = useCallback(async () => {
    const bars = barsRef.current
      ? Array.from(barsRef.current.querySelectorAll<HTMLElement>(".rp-bar"))
      : [];
    let smooth = 0;

    const tick = () => {
      if (!holdingRef.current) return;

      if (timerRef.current) {
        timerRef.current.textContent = formatClock(
          performance.now() - holdStartRef.current
        );
      }

      const analyser = analyserRef.current;
      if (analyser) {
        analyser.getByteFrequencyData(FREQ_DATA);

        let sum = 0;
        for (let i = 1; i < 48; i++) sum += FREQ_DATA[i];
        const level = Math.min(1, sum / 47 / 110);
        smooth = smooth * 0.65 + level * 0.35;
        orbRef.current?.style.setProperty("--lvl", smooth.toFixed(3));

        bars.forEach((bar, i) => {
          const distance = i < HALF_BARS ? HALF_BARS - 1 - i : i - HALF_BARS;
          const value = FREQ_DATA[2 + Math.floor(distance * 1.6)] / 255;
          const scale = Math.max(0.1, Math.min(1, value * 1.3));
          bar.style.transform = `scaleY(${scale.toFixed(3)})`;
        });
      }

      rafRef.current = requestAnimationFrame(tick);
    };

    rafRef.current = requestAnimationFrame(tick);

    if (!navigator.mediaDevices?.getUserMedia) return;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
      });

      if (!holdingRef.current) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      streamRef.current = stream;

      const ctx = audioCtxRef.current ?? new AudioContext();
      audioCtxRef.current = ctx;
      if (ctx.state === "suspended") await ctx.resume();

      // released while we were waiting
      if (!holdingRef.current || streamRef.current !== stream) return;

      const source = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      analyser.smoothingTimeConstant = 0.7;
      source.connect(analyser);

      sourceRef.current = source;
      analyserRef.current = analyser;
    } catch (err) {
      const name = (err as DOMException | undefined)?.name;
      if (name === "NotAllowedError" || name === "SecurityError") {
        setMicError(MIC_BLOCKED_MSG);
      }
    }
  }, []);

  // ============================================
  // SPEECH RECOGNITION (push-to-talk)
  // ============================================

  const finalize = useCallback(() => {
    clearTimeout(finalizeTimerRef.current);
    if (finalizedRef.current) return;

    finalizedRef.current = true;
    recognitionRef.current = null;
    setListening(false);
    setLiveText("");

    if (micBlockedRef.current) return;

    if (cancelledRef.current) {
      showToast("Cancelled — nothing was sent");
      return;
    }

    const text = transcriptRef.current.trim();
    if (!text) {
      showToast(
        heldMsRef.current < 700
          ? "Keep holding while you speak"
          : "Didn't catch that — try again a little louder"
      );
      return;
    }

    // keep what they said if it couldn't go out
    if (!sendText(text, "voice")) {
      setInput(text);
      setMode("text");
    }
  }, [sendText, showToast]);

  const startRecognition = useCallback((): boolean => {
    const Recognition = getRecognitionCtor();
    if (!Recognition) return false;

    const spawn = (): boolean => {
      const rec = new Recognition();
      rec.lang = "en-US";
      rec.continuous = true;
      rec.interimResults = true;
      rec.maxAlternatives = 1;

      rec.onresult = (event) => {
        let session = "";
        for (let i = 0; i < event.results.length; i++) {
          session += event.results[i][0].transcript;
        }
        const full = `${committedRef.current} ${session}`
          .replace(/\s+/g, " ")
          .trim();
        transcriptRef.current = full;
        setLiveText(full);
      };

      rec.onerror = (event) => {
        if (event.error === "not-allowed" || event.error === "service-not-allowed") {
          micBlockedRef.current = true;
          setMicError(MIC_BLOCKED_MSG);
        } else if (event.error === "audio-capture") {
          micBlockedRef.current = true;
          setMicError("No microphone was found. Plug one in, or type instead.");
        } else if (event.error === "network") {
          showToast("Speech service unreachable — check your connection");
        }
      };

      rec.onend = () => {
        if (recognitionRef.current !== rec) return;

        // Chrome ends sessions on its own after silence – keep going while the key is held
        if (holdingRef.current && !cancelledRef.current && !micBlockedRef.current) {
          committedRef.current = transcriptRef.current;
          if (spawn()) return;
        }

        finalize();
      };

      recognitionRef.current = rec;
      try {
        rec.start();
        return true;
      } catch {
        recognitionRef.current = null;
        return false;
      }
    };

    return spawn();
  }, [finalize, showToast]);

  const startHold = useCallback(() => {
    if (holdingRef.current || !startedRef.current || summaryOpenRef.current) return;

    if (limitRef.current) {
      setLimitReached(true);
      return;
    }

    if (!getRecognitionCtor()) {
      showToast("Voice input isn't supported in this browser — type instead");
      setMode("text");
      return;
    }

    if (isProcessingRef.current) {
      showToast(`Hang on — ${roleRef.current.title} is still replying`);
      setShakeKey((k) => k + 1);
      return;
    }

    // previous capture still wrapping up
    if (!finalizedRef.current) return;

    stopSpeaking(); // barge-in

    holdingRef.current = true;
    holdStartRef.current = performance.now();
    committedRef.current = "";
    transcriptRef.current = "";
    cancelledRef.current = false;
    micBlockedRef.current = false;
    finalizedRef.current = false;
    stickToBottomRef.current = true;

    setHolding(true);
    setListening(true);
    setLiveText("");

    if (!startRecognition()) {
      holdingRef.current = false;
      finalizedRef.current = true;
      setHolding(false);
      setListening(false);
      showToast("Couldn't start the microphone — try again");
      return;
    }

    void startMeter();
  }, [showToast, startMeter, startRecognition, stopSpeaking]);

  const releaseHold = useCallback(
    (cancel = false) => {
      if (!holdingRef.current) return;

      holdingRef.current = false;
      heldMsRef.current = performance.now() - holdStartRef.current;
      if (cancel) cancelledRef.current = true;

      setHolding(false);
      stopMeter();

      const rec = recognitionRef.current;
      if (!rec) {
        finalize();
        return;
      }

      try {
        if (cancel) rec.abort();
        else rec.stop(); // final results arrive, then onend → finalize
      } catch {
        // already stopped
      }

      clearTimeout(finalizeTimerRef.current);
      finalizeTimerRef.current = setTimeout(finalize, 2000);
    },
    [finalize, stopMeter]
  );

  // ============================================
  // SESSION FLOW
  // ============================================

  const beginSession = useCallback(() => {
    if (startedRef.current) return;
    startedRef.current = true;

    const storedMute = localStorage.getItem("rp_tts_muted") === "1";
    mutedRef.current = storedMute;
    setMuted(storedMute);

    setStarted(true);
    setSessionStart(Date.now());

    // ask for the mic now so the first Space-hold isn't eaten by the permission prompt
    navigator.mediaDevices
      ?.getUserMedia?.({ audio: true })
      .then((stream) => stream.getTracks().forEach((t) => t.stop()))
      .catch((err: DOMException) => {
        if (err?.name === "NotAllowedError") setMicError(MIC_BLOCKED_MSG);
      });

    const r = roleRef.current;
    const greeting = `Hello 👋 I am your ${r.title}. ${r.scenario} Let's begin our conversation.`;
    const greetingId = uid();

    setMessages([{ id: greetingId, role: "bot", content: "", streaming: true }]);

    clearTimeout(greetTimerRef.current);
    greetTimerRef.current = setTimeout(() => {
      setMessages((prev) =>
        prev.map((m) =>
          m.id === greetingId ? { ...m, content: greeting, streaming: false } : m
        )
      );
      speak(greeting, greetingId);
    }, 1100);
  }, [speak]);

  const endSession = () => {
    releaseHold(true);
    stopSpeaking();
    summaryOpenRef.current = true;
    setEndedAt(Date.now());
    setShowSummary(true);
  };

  const closeSummary = useCallback(() => {
    summaryOpenRef.current = false;
    setEndedAt(null);
    setShowSummary(false);
  }, []);

  const practiceAgain = () => {
    pendingRef.current = null;
    clearTimeout(replyTimerRef.current);
    setProcessing(false);
    stopSpeaking();
    setInput("");
    closeSummary();
    startedRef.current = false;
    beginSession();
  };

  const toggleMute = () => {
    const next = !mutedRef.current;
    mutedRef.current = next;
    setMuted(next);
    localStorage.setItem("rp_tts_muted", next ? "1" : "0");
    if (next) stopSpeaking();
  };

  // ============================================
  // KEYBOARD: HOLD SPACE TO TALK
  // ============================================

  useEffect(() => {
    const isTypingTarget = (el: Element | null) =>
      !!el &&
      (el.tagName === "INPUT" ||
        el.tagName === "TEXTAREA" ||
        el.tagName === "SELECT" ||
        (el as HTMLElement).isContentEditable);

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code === "Escape") {
        if (holdingRef.current) {
          e.preventDefault();
          releaseHold(true);
        } else if (summaryOpenRef.current) {
          closeSummary();
        }
        return;
      }

      if (!startedRef.current) {
        if (e.code === "Enter" || e.code === "Space") {
          e.preventDefault();
          beginSession();
        }
        return;
      }

      if (e.code !== "Space") return;
      if (isTypingTarget(document.activeElement)) return;

      e.preventDefault();
      if (e.repeat) return;

      // stop a focused button from also "clicking" on keyup
      const active = document.activeElement as HTMLElement | null;
      if (active && active !== document.body) active.blur();

      startHold();
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== "Space" || !holdingRef.current) return;
      e.preventDefault();
      releaseHold();
    };

    // key-up never arrives if the window loses focus mid-hold
    const onBlur = () => releaseHold();
    const onVisibility = () => {
      if (document.hidden) releaseHold();
    };

    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", onVisibility);

    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [beginSession, closeSummary, releaseHold, startHold]);

  // ============================================
  // CLEANUP ON LEAVE
  // ============================================

  useEffect(() => {
    return () => {
      holdingRef.current = false;
      try {
        recognitionRef.current?.abort();
      } catch {
        // ignore
      }
      recognitionRef.current = null;
      stopMeter();
      audioCtxRef.current?.close().catch(() => {});
      audioCtxRef.current = null;
      clearTimeout(replyTimerRef.current);
      clearTimeout(greetTimerRef.current);
      clearTimeout(finalizeTimerRef.current);
      clearTimeout(toastTimerRef.current);
      if ("speechSynthesis" in window) window.speechSynthesis.cancel();
    };
  }, [stopMeter]);

  // ============================================
  // AUTO SCROLL (unless the user scrolled up)
  // ============================================

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  }, [messages, liveText, listening]);

  const onScroll = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickToBottomRef.current =
      el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  };

  useEffect(() => {
    if (inputMode === "text" && started) inputRef.current?.focus();
  }, [inputMode, started]);

  // ============================================
  // DERIVED
  // ============================================

  const phase: Phase = listening
    ? "listening"
    : isProcessing
      ? "thinking"
      : speakingId
        ? "speaking"
        : "idle";

  const statusLabel =
    connection === "offline"
      ? "Reconnecting to server…"
      : phase === "listening"
        ? holding
          ? "Listening to you…"
          : "Wrapping up…"
        : phase === "thinking"
          ? `${role.title} is thinking…`
          : phase === "speaking"
            ? `${role.title} is speaking`
            : started
              ? "Your turn to speak"
              : "Ready when you are";

  const stats = useMemo(() => {
    const userMessages = messages.filter((m) => m.role === "user");
    const fixes = userMessages.filter((m) => m.correction?.fixed);
    return {
      turns: userMessages.length,
      words: userMessages.reduce((n, m) => n + countWords(m.content), 0),
      fixes,
      natural: userMessages.filter((m) => m.reviewed && !m.correction?.fixed)
        .length,
    };
  }, [messages]);

  // ============================================
  // UI
  // ============================================

  return (
    <div className="flex h-dvh flex-col overflow-hidden bg-[#050816] text-white">
      <Navbar />

      <main className="relative flex min-h-0 flex-1">
        {/* ambient background */}
        <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden">
          <div className="rp-blob absolute -left-32 -top-40 h-[520px] w-[520px] rounded-full bg-blue-600/20 blur-[120px]" />
          <div className="rp-blob rp-blob-slow absolute -right-40 top-1/3 h-[560px] w-[560px] rounded-full bg-violet-600/15 blur-[130px]" />
          <div className="rp-blob absolute -bottom-48 left-1/3 h-[420px] w-[420px] rounded-full bg-cyan-500/10 blur-[120px]" />
          <div className="rp-grid absolute inset-0" />
        </div>

        {/* glow that rises while you speak */}
        <div
          aria-hidden
          className={`pointer-events-none absolute inset-x-0 bottom-0 z-0 h-80 bg-[radial-gradient(ellipse_at_bottom,rgba(34,211,238,0.22),transparent_65%)] transition-opacity duration-500 ${
            phase === "listening" ? "opacity-100" : "opacity-0"
          }`}
        />

        {/* ================= SIDEBAR ================= */}
        <aside className="relative z-10 hidden w-[340px] shrink-0 flex-col border-r border-white/[0.06] bg-white/[0.02] backdrop-blur-xl lg:flex xl:w-[370px]">
          <div className="rp-scroll flex-1 space-y-5 overflow-y-auto p-6">
            {/* character */}
            <div className="relative overflow-hidden rounded-[28px] border border-white/10 bg-gradient-to-br from-blue-600/15 via-indigo-600/10 to-transparent p-6">
              <div className="absolute -right-10 -top-10 h-40 w-40 rounded-full bg-cyan-400/10 blur-3xl" />
              <div className="relative flex items-center gap-4">
                <div
                  data-phase={phase === "listening" ? "idle" : phase}
                  className="rp-aura relative grid h-20 w-20 shrink-0 place-items-center rounded-[26px] border border-white/15 bg-gradient-to-br from-blue-500/30 to-cyan-400/20 text-5xl shadow-[0_18px_50px_-12px_rgba(59,130,246,0.55)]"
                >
                  {role.avatar}
                </div>
                <div className="min-w-0">
                  <div className="text-[10px] font-bold uppercase tracking-[0.22em] text-cyan-300/80">
                    Your partner
                  </div>
                  <h2 className="mt-1 text-2xl font-black leading-tight">
                    {role.title}
                  </h2>
                  <div className="mt-2 inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-2.5 py-1 text-[11px] capitalize text-slate-300">
                    <Volume2 className="h-3 w-3" />
                    {role.voiceType} voice
                  </div>
                </div>
              </div>

              <div className="relative mt-5 flex items-center gap-2 text-xs text-slate-400">
                <span className={`h-2 w-2 rounded-full ${PHASE_DOT[phase]}`} />
                {statusLabel}
              </div>
            </div>

            <InfoBlock icon={MessagesSquare} label="Scenario">
              {role.scenario}
            </InfoBlock>

            <InfoBlock icon={Target} label="Speaking goal" accent>
              {role.instruction}
            </InfoBlock>

            <div className="grid grid-cols-2 gap-3">
              <Stat
                icon={Clock}
                label="Time"
                value={<SessionClock start={sessionStart} frozenAt={endedAt} />}
              />
              <Stat icon={MessagesSquare} label="Replies" value={stats.turns} />
              <Stat icon={Mic} label="Words said" value={stats.words} />
              <Stat icon={WandSparkles} label="Fixes" value={stats.fixes.length} />
            </div>

            <div>
              <div className="mb-2.5 flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.18em] text-slate-500">
                <Lightbulb className="h-3.5 w-3.5" />
                Stuck? Try saying
              </div>
              <div className="flex flex-col gap-2">
                {HELPER_PHRASES.map((phrase) => (
                  <button
                    key={phrase}
                    type="button"
                    onClick={() => sendText(phrase, "text")}
                    disabled={!started || isProcessing || listening}
                    className="rounded-xl border border-white/[0.07] bg-white/[0.03] px-3.5 py-2.5 text-left text-sm text-slate-300 transition hover:border-cyan-400/30 hover:bg-cyan-400/[0.06] hover:text-white disabled:pointer-events-none disabled:opacity-40"
                  >
                    “{phrase}”
                  </button>
                ))}
              </div>
            </div>
          </div>

          <div className="border-t border-white/[0.06] p-4">
            <button
              type="button"
              onClick={endSession}
              disabled={!started}
              className="flex w-full items-center justify-center gap-2 rounded-2xl border border-white/10 bg-white/[0.04] py-3 text-sm font-bold text-slate-200 transition hover:border-rose-400/30 hover:bg-rose-500/10 hover:text-rose-100 disabled:opacity-40"
            >
              <Flag className="h-4 w-4" />
              End session & review
            </button>
          </div>
        </aside>

        {/* ================= CHAT STAGE ================= */}
        <section className="relative z-10 flex min-w-0 flex-1 flex-col">
          {/* header */}
          <header className="flex h-16 shrink-0 items-center gap-3 border-b border-white/[0.06] bg-[#050816]/40 px-4 backdrop-blur-xl sm:px-6">
            <Link
              href="/role-play"
              aria-label="Back to scenarios"
              className="grid h-9 w-9 place-items-center rounded-xl border border-white/10 bg-white/[0.04] text-slate-300 transition hover:bg-white/10 hover:text-white"
            >
              <ArrowLeft className="h-4 w-4" />
            </Link>

            <div
              data-phase={phase === "listening" ? "idle" : phase}
              className="rp-aura relative grid h-10 w-10 shrink-0 place-items-center rounded-2xl border border-white/10 bg-gradient-to-br from-blue-500/30 to-cyan-400/20 text-xl lg:hidden"
            >
              {role.avatar}
            </div>

            <div className="min-w-0">
              <div className="truncate font-bold leading-tight">
                <span className="lg:hidden">{role.title}</span>
                <span className="hidden lg:inline">Live roleplay</span>
              </div>
              <div
                aria-live="polite"
                className="flex items-center gap-1.5 truncate text-xs text-slate-400"
              >
                <span
                  className={`h-1.5 w-1.5 shrink-0 rounded-full ${
                    connection === "offline" ? "bg-amber-400" : PHASE_DOT[phase]
                  }`}
                />
                {statusLabel}
              </div>
            </div>

            <div className="ml-auto flex items-center gap-2">
              {connection !== "online" && (
                <span className="hidden items-center gap-1.5 rounded-full border border-amber-400/20 bg-amber-400/10 px-3 py-1 text-xs font-semibold text-amber-200 sm:inline-flex">
                  <WifiOff className="h-3.5 w-3.5" />
                  {connection === "connecting" ? "Connecting" : "Offline"}
                </span>
              )}
              <button
                type="button"
                onClick={endSession}
                disabled={!started}
                className="inline-flex items-center gap-1.5 rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-xs font-bold text-slate-300 transition hover:bg-white/10 hover:text-white disabled:opacity-40 lg:hidden"
              >
                <Flag className="h-3.5 w-3.5" />
                End
              </button>
            </div>
          </header>

          {/* messages */}
          <div
            ref={scrollRef}
            onScroll={onScroll}
            className="rp-scroll min-h-0 flex-1 overflow-y-auto"
          >
            <div className="mx-auto max-w-3xl space-y-6 px-4 py-8 sm:px-6">
              {started && (
                <div className="flex justify-center">
                  <div className="inline-flex items-center gap-2 rounded-full border border-white/10 bg-white/[0.04] px-4 py-1.5 text-xs text-slate-400">
                    <Sparkles className="h-3.5 w-3.5 text-cyan-300" />
                    Scene started · mistakes are welcome here
                  </div>
                </div>
              )}

              {messages.map((message, index) =>
                message.role === "bot" ? (
                  <BotBubble
                    key={message.id}
                    message={message}
                    role={role}
                    speaking={speakingId === message.id}
                    onReplay={() =>
                      speakingId === message.id
                        ? stopSpeaking()
                        : speak(message.content, message.id)
                    }
                    onRetry={
                      messages[index - 1]?.role === "user"
                        ? () => retryReply(message.id)
                        : undefined
                    }
                  />
                ) : (
                  <UserBubble key={message.id} message={message} />
                )
              )}

              {listening && <LiveBubble text={liveText} holding={holding} />}
            </div>
          </div>

          {/* ================= PUSH-TO-TALK DOCK ================= */}
          <div className="relative shrink-0 border-t border-white/[0.06] bg-[#050816]/60 backdrop-blur-2xl">
            {toast && (
              <div
                key={toast.id}
                role="status"
                className="rp-toast absolute -top-14 left-1/2 z-20 whitespace-nowrap rounded-full border border-white/10 bg-slate-900/95 px-4 py-2 text-sm text-slate-100 shadow-2xl"
              >
                {toast.text}
              </div>
            )}

            <div className="mx-auto max-w-3xl px-4 pb-5 pt-4 sm:px-6">
              {micError && (
                <div className="mb-4 flex items-start gap-3 rounded-2xl border border-rose-400/20 bg-rose-500/10 px-4 py-3 text-sm text-rose-100">
                  <MicOff className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />
                  <span className="flex-1">{micError}</span>
                  <button
                    type="button"
                    aria-label="Dismiss"
                    onClick={() => setMicError(null)}
                    className="text-rose-300 hover:text-white"
                  >
                    <X className="h-4 w-4" />
                  </button>
                </div>
              )}

              {inputMode === "text" ? (
                <>
                  <form
                    onSubmit={submitText}
                    className="flex items-center gap-2 rounded-2xl border border-white/10 bg-white/[0.05] p-1.5 transition focus-within:border-cyan-400/40 focus-within:shadow-[0_0_0_4px_rgba(34,211,238,0.08)]"
                  >
                    <input
                      ref={inputRef}
                      value={input}
                      onChange={(e) => setInput(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Escape") e.currentTarget.blur();
                      }}
                      placeholder={`Reply to ${role.title}…`}
                      className="min-w-0 flex-1 bg-transparent px-4 py-3 text-[15px] outline-none placeholder:text-slate-500"
                    />
                    {speechSupported && (
                      <button
                        type="button"
                        onClick={() => setMode("voice")}
                        aria-label="Switch to voice"
                        className="grid h-11 w-11 place-items-center rounded-xl text-slate-400 transition hover:bg-white/10 hover:text-white"
                      >
                        <Mic className="h-5 w-5" />
                      </button>
                    )}
                    <button
                      type="submit"
                      disabled={!input.trim() || isProcessing}
                      aria-label="Send"
                      className="grid h-11 w-11 place-items-center rounded-xl bg-gradient-to-br from-blue-600 to-cyan-500 text-white shadow-[0_10px_30px_-8px_rgba(34,211,238,0.6)] transition hover:brightness-110 disabled:opacity-40 disabled:shadow-none"
                    >
                      <SendHorizontal className="h-5 w-5" />
                    </button>
                  </form>
                  <div className="mt-3 flex items-center justify-between text-xs text-slate-500">
                    <span>
                      <Kbd>Enter</Kbd> to send
                    </span>
                    {speechSupported ? (
                      <span className="[@media(pointer:coarse)]:hidden">
                        <Kbd>Esc</Kbd>, then hold <Kbd>Space</Kbd> to talk
                      </span>
                    ) : (
                      <span>Voice input needs Chrome or Edge</span>
                    )}
                    <button
                      type="button"
                      onClick={toggleMute}
                      className="inline-flex items-center gap-1.5 text-slate-400 hover:text-white"
                    >
                      {muted ? <VolumeX className="h-3.5 w-3.5" /> : <Volume2 className="h-3.5 w-3.5" />}
                      {muted ? "Voice off" : "Voice on"}
                    </button>
                  </div>
                </>
              ) : (
                <>
                  {/* waveform + orb */}
                  <div
                    ref={barsRef}
                    data-phase={phase}
                    className="rp-bars group flex items-center justify-center gap-5 sm:gap-8"
                  >
                    <WaveSide bars={BARS.slice(0, HALF_BARS)} />

                    <div ref={orbRef} data-phase={phase} className="rp-orb relative h-24 w-24 shrink-0">
                      <span className={`rp-ring rp-ring-3 ${RING_SKIN[phase]}`} />
                      <span className={`rp-ring rp-ring-2 ${RING_SKIN[phase]}`} />
                      <span className={`rp-ring rp-ring-1 ${RING_SKIN[phase]}`} />
                      {phase === "thinking" && (
                        <span className="rp-ring rp-conic rp-spin" style={{ inset: -7 }} />
                      )}

                      <button
                        type="button"
                        aria-label="Press and hold to talk"
                        aria-pressed={holding}
                        onPointerDown={(e) => {
                          if (e.button !== 0) return;
                          e.preventDefault();
                          e.currentTarget.setPointerCapture(e.pointerId);
                          startHold();
                        }}
                        onPointerUp={() => releaseHold()}
                        onPointerCancel={() => releaseHold()}
                        onContextMenu={(e) => e.preventDefault()}
                        className={`relative z-10 grid h-full w-full touch-none select-none place-items-center rounded-full transition-all duration-300 ${ORB_SKIN[phase]}`}
                      >
                        {phase === "thinking" ? (
                          <Sparkles className="h-8 w-8 animate-pulse" />
                        ) : phase === "speaking" ? (
                          <AudioLines className="h-9 w-9" />
                        ) : (
                          <Mic className="h-9 w-9" strokeWidth={2.2} />
                        )}
                      </button>
                    </div>

                    <WaveSide bars={BARS.slice(HALF_BARS)} />
                  </div>

                  {/* status line */}
                  <div
                    key={shakeKey}
                    className={`mt-5 flex h-5 items-center justify-center text-sm ${
                      shakeKey ? "rp-shake" : ""
                    }`}
                  >
                    {phase === "listening" ? (
                      holding ? (
                        <span className="flex items-center gap-2 text-cyan-100">
                          <span className="h-2 w-2 animate-pulse rounded-full bg-rose-500" />
                          <span ref={timerRef} className="font-mono tabular-nums">
                            0:00
                          </span>
                          <span className="text-slate-500">·</span>
                          Release to send
                          <span className="hidden text-slate-500 [@media(pointer:fine)]:inline">
                            · <Kbd>Esc</Kbd> cancels
                          </span>
                        </span>
                      ) : (
                        <span className="text-cyan-200/80">Sending…</span>
                      )
                    ) : phase === "thinking" ? (
                      <span className="rp-shimmer font-semibold">
                        {role.title} is thinking…
                      </span>
                    ) : phase === "speaking" ? (
                      <span className="text-indigo-200">
                        <span className="[@media(pointer:coarse)]:hidden">Hold Space to interrupt</span>
                        <span className="hidden [@media(pointer:coarse)]:inline">Hold the mic to interrupt</span>
                      </span>
                    ) : (
                      <span className="text-slate-400">
                        <span className="[@media(pointer:coarse)]:hidden">
                          Hold <span className="font-semibold text-white">Space</span> and speak — release to send
                        </span>
                        <span className="hidden [@media(pointer:coarse)]:inline">
                          Press & hold the mic, then speak
                        </span>
                      </span>
                    )}
                  </div>

                  {/* controls */}
                  <div className="mt-4 flex items-center justify-between gap-3">
                    <button
                      type="button"
                      onClick={() => setMode("text")}
                      className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-xs font-semibold text-slate-300 transition hover:bg-white/[0.08] hover:text-white"
                    >
                      <Keyboard className="h-4 w-4" />
                      <span className="hidden sm:inline">Type instead</span>
                    </button>

                    <kbd
                      aria-hidden
                      data-pressed={holding}
                      className="rp-key inline-flex h-11 w-56 items-center justify-center rounded-xl border border-white/15 bg-gradient-to-b from-slate-700/80 to-slate-800/80 font-mono text-[11px] font-bold uppercase tracking-[0.4em] text-slate-300 [@media(pointer:coarse)]:hidden data-[pressed=true]:border-cyan-300/60 data-[pressed=true]:from-cyan-500/30 data-[pressed=true]:to-cyan-700/20 data-[pressed=true]:text-cyan-100 sm:w-64"
                    >
                      space
                    </kbd>

                    <button
                      type="button"
                      onClick={toggleMute}
                      className="inline-flex items-center gap-2 rounded-xl border border-white/10 bg-white/[0.04] px-3 py-2 text-xs font-semibold text-slate-300 transition hover:bg-white/[0.08] hover:text-white"
                    >
                      {muted ? <VolumeX className="h-4 w-4" /> : <Volume2 className="h-4 w-4" />}
                      <span className="hidden sm:inline">{muted ? "Voice off" : "Voice on"}</span>
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </section>

        {/* ================= OVERLAYS ================= */}
        {!started && (
          <IntroOverlay
            role={role}
            speechSupported={speechSupported}
            onStart={beginSession}
          />
        )}

        {showSummary && (
          <SummaryOverlay
            role={role}
            turns={stats.turns}
            words={stats.words}
            natural={stats.natural}
            fixes={stats.fixes}
            sessionStart={sessionStart}
            endedAt={endedAt}
            onClose={closeSummary}
            onRestart={practiceAgain}
          />
        )}

        {limitReached && <LimitOverlay />}
      </main>
    </div>
  );
}

// ============================================
// MESSAGE BUBBLES
// ============================================

function BotBubble({
  message,
  role,
  speaking,
  onReplay,
  onRetry,
}: {
  message: Message;
  role: Role;
  speaking: boolean;
  onReplay: () => void;
  onRetry?: () => void;
}) {
  const waiting = message.streaming && !message.content;

  return (
    <div className="rp-in flex items-end gap-3">
      <div
        data-phase={speaking ? "speaking" : waiting ? "thinking" : "idle"}
        className="rp-aura relative grid h-10 w-10 shrink-0 place-items-center rounded-2xl border border-white/10 bg-gradient-to-br from-indigo-500/30 to-cyan-500/20 text-xl"
      >
        {role.avatar}
      </div>

      <div className="min-w-0 max-w-[85%] sm:max-w-[75%]">
        <div className="mb-1.5 flex items-center gap-2 text-xs text-slate-500">
          <span className="font-semibold text-slate-300">{role.title}</span>
          {speaking && (
            <span className="inline-flex items-center gap-1 text-indigo-300">
              <AudioLines className="h-3.5 w-3.5" />
              speaking
            </span>
          )}
        </div>

        <div
          className={`rounded-3xl rounded-bl-lg border px-5 py-3.5 text-[15px] leading-relaxed shadow-[0_10px_40px_-15px_rgba(0,0,0,0.6)] backdrop-blur-md transition-colors ${
            message.error
              ? "border-rose-400/20 bg-rose-500/[0.08] text-rose-100"
              : speaking
                ? "border-indigo-400/30 bg-indigo-500/[0.1] text-slate-50"
                : "border-white/10 bg-white/[0.06] text-slate-100"
          }`}
        >
          {message.error ? (
            <div className="flex items-start gap-3">
              <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />
              <div>
                <p>{message.error}</p>
                {onRetry && (
                  <button
                    type="button"
                    onClick={onRetry}
                    className="mt-2 inline-flex items-center gap-1.5 text-sm font-semibold text-rose-200 hover:text-white"
                  >
                    <RotateCcw className="h-3.5 w-3.5" />
                    Send again
                  </button>
                )}
              </div>
            </div>
          ) : waiting ? (
            <span className="flex items-center gap-1.5 py-1.5" aria-label="Typing">
              <span className="rp-dot h-2 w-2 rounded-full bg-slate-300" />
              <span className="rp-dot h-2 w-2 rounded-full bg-slate-300" />
              <span className="rp-dot h-2 w-2 rounded-full bg-slate-300" />
            </span>
          ) : (
            <p className={`whitespace-pre-wrap ${message.streaming ? "rp-caret" : ""}`}>
              {message.content}
            </p>
          )}
        </div>

        {!message.streaming && !message.error && message.content && (
          <button
            type="button"
            onClick={onReplay}
            className="mt-1.5 inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-slate-500 transition hover:bg-white/5 hover:text-slate-200"
          >
            {speaking ? (
              <>
                <Square className="h-3 w-3 fill-current" /> Stop
              </>
            ) : (
              <>
                <Play className="h-3 w-3 fill-current" /> Replay
              </>
            )}
          </button>
        )}
      </div>
    </div>
  );
}

function UserBubble({ message }: { message: Message }) {
  const correction = message.correction;

  return (
    <div className="rp-in flex justify-end">
      <div className="min-w-0 max-w-[85%] sm:max-w-[75%]">
        <div className="mb-1.5 flex items-center justify-end gap-1.5 text-xs text-slate-500">
          {message.via === "voice" ? (
            <Mic className="h-3 w-3" />
          ) : (
            <Keyboard className="h-3 w-3" />
          )}
          You
        </div>

        <div className="rounded-3xl rounded-br-lg bg-gradient-to-br from-blue-600 to-cyan-500 px-5 py-3.5 text-[15px] leading-relaxed text-white shadow-[0_12px_40px_-12px_rgba(34,211,238,0.45)]">
          {message.content}
        </div>

        {correction ? (
          <div className="rp-in mt-2.5 rounded-2xl border border-amber-300/20 bg-amber-300/[0.06] p-4">
            <div className="flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.14em] text-amber-300">
              <WandSparkles className="h-3.5 w-3.5" />
              {correction.fixed ? "More natural" : "Tip"}
            </div>
            {correction.fixed && (
              <p className="mt-1.5 text-[15px] font-medium text-amber-50">
                {correction.fixed}
              </p>
            )}
            {correction.explanation && (
              <p className="mt-1.5 text-sm leading-relaxed text-slate-400">
                {correction.explanation}
              </p>
            )}
          </div>
        ) : message.reviewed ? (
          <div className="rp-in mt-2 flex justify-end">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-400/20 bg-emerald-400/10 px-2.5 py-1 text-[11px] font-semibold text-emerald-300">
              <Check className="h-3 w-3" />
              Sounds natural
            </span>
          </div>
        ) : null}
      </div>
    </div>
  );
}

function LiveBubble({ text, holding }: { text: string; holding: boolean }) {
  return (
    <div className="rp-in flex justify-end">
      <div className="min-w-0 max-w-[85%] sm:max-w-[75%]">
        <div className="mb-1.5 flex items-center justify-end gap-2 text-xs text-cyan-300">
          <span className="relative flex h-2 w-2">
            <span className="absolute inset-0 animate-ping rounded-full bg-cyan-400 opacity-75" />
            <span className="relative h-2 w-2 rounded-full bg-cyan-400" />
          </span>
          {holding ? "Listening" : "Finishing up"}
        </div>
        <div className="rounded-3xl rounded-br-lg border border-dashed border-cyan-300/40 bg-cyan-400/[0.07] px-5 py-3.5 text-[15px] leading-relaxed text-cyan-50 shadow-[0_0_40px_-10px_rgba(34,211,238,0.4)]">
          {text ? (
            <span className="rp-caret">{text}</span>
          ) : (
            <span className="rp-caret text-cyan-200/60">Start speaking…</span>
          )}
        </div>
      </div>
    </div>
  );
}

// ============================================
// DOCK PIECES
// ============================================

function WaveSide({ bars }: { bars: typeof BARS }) {
  return (
    <div className="flex h-12 items-center gap-[3px]">
      {bars.map((bar) => (
        <span
          key={bar.i}
          className="rp-bar block h-12 w-[3px] rounded-full bg-slate-500 group-data-[phase=listening]:bg-cyan-300 group-data-[phase=speaking]:bg-indigo-400 group-data-[phase=thinking]:bg-violet-400/60"
          style={
            {
              "--peak": bar.peak,
              animationDelay: `${bar.delay}s`,
              opacity: 1 - bar.d / 17,
            } as CSSProperties
          }
        />
      ))}
    </div>
  );
}

function Kbd({ children }: { children: ReactNode }) {
  return (
    <kbd className="mx-0.5 rounded-md border border-white/15 bg-white/[0.06] px-1.5 py-0.5 font-mono text-[10px] text-slate-300">
      {children}
    </kbd>
  );
}

// ============================================
// SIDEBAR PIECES
// ============================================

function InfoBlock({
  icon: Icon,
  label,
  accent,
  children,
}: {
  icon: LucideIcon;
  label: string;
  accent?: boolean;
  children: ReactNode;
}) {
  return (
    <div
      className={`rounded-2xl border p-4 ${
        accent
          ? "border-cyan-400/15 bg-cyan-400/[0.05]"
          : "border-white/[0.07] bg-white/[0.03]"
      }`}
    >
      <div
        className={`mb-2 flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.18em] ${
          accent ? "text-cyan-300" : "text-slate-500"
        }`}
      >
        <Icon className="h-3.5 w-3.5" />
        {label}
      </div>
      <p className="text-sm leading-relaxed text-slate-300">{children}</p>
    </div>
  );
}

function Stat({
  icon: Icon,
  label,
  value,
}: {
  icon: LucideIcon;
  label: string;
  value: ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-white/[0.03] p-4">
      <Icon className="mb-2 h-4 w-4 text-slate-500" />
      <div className="text-2xl font-black tabular-nums">{value}</div>
      <div className="text-xs text-slate-500">{label}</div>
    </div>
  );
}

function SessionClock({
  start,
  frozenAt,
}: {
  start: number | null;
  frozenAt?: number | null;
}) {
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!start || frozenAt) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [start, frozenAt]);

  if (!start) return <>0:00</>;
  return <>{formatClock((frozenAt ?? now) - start)}</>;
}

// ============================================
// OVERLAYS
// ============================================

function IntroOverlay({
  role,
  speechSupported,
  onStart,
}: {
  role: Role;
  speechSupported: boolean;
  onStart: () => void;
}) {
  return (
    <div className="rp-scroll absolute inset-0 z-30 flex items-center justify-center overflow-y-auto bg-[#050816]/75 p-4 backdrop-blur-md">
      <div className="rp-in relative my-auto w-full max-w-lg overflow-hidden rounded-[32px] border border-white/10 bg-gradient-to-b from-white/[0.09] to-white/[0.02] p-7 text-center shadow-[0_40px_120px_-20px_rgba(0,0,0,0.8)] sm:p-9">
        <div className="absolute -top-24 left-1/2 h-48 w-72 -translate-x-1/2 rounded-full bg-blue-500/25 blur-3xl" />

        <div className="relative">
          <div className="rp-float mx-auto grid h-28 w-28 place-items-center rounded-[34px] border border-white/15 bg-gradient-to-br from-blue-500/30 via-indigo-500/20 to-cyan-400/30 text-6xl shadow-[0_20px_60px_-10px_rgba(59,130,246,0.6)]">
            {role.avatar}
          </div>

          <div className="mt-6 inline-flex items-center gap-2 rounded-full border border-cyan-400/20 bg-cyan-400/10 px-3 py-1 text-[11px] font-bold uppercase tracking-[0.2em] text-cyan-300">
            <Sparkles className="h-3.5 w-3.5" />
            Live roleplay
          </div>

          <h1 className="mt-4 text-3xl font-black tracking-tight sm:text-4xl">
            {role.title}
          </h1>
          <p className="mt-3 leading-relaxed text-slate-400">{role.scenario}</p>

          <div className="mt-6 flex items-start gap-3 rounded-2xl border border-cyan-400/15 bg-cyan-400/[0.05] p-4 text-left">
            <Target className="mt-0.5 h-4 w-4 shrink-0 text-cyan-300" />
            <p className="text-sm leading-relaxed text-slate-300">
              <span className="font-semibold text-white">Your goal: </span>
              {role.instruction}
            </p>
          </div>

          {speechSupported ? (
            <div className="mt-6 grid grid-cols-3 gap-3 text-xs text-slate-400">
              <Step n={1} title="Hold">
                <span className="[@media(pointer:coarse)]:hidden">Space</span>
                <span className="hidden [@media(pointer:coarse)]:inline">the mic</span>
              </Step>
              <Step n={2} title="Speak">naturally</Step>
              <Step n={3} title="Release">to send</Step>
            </div>
          ) : (
            <p className="mt-6 rounded-2xl border border-amber-400/20 bg-amber-400/10 px-4 py-3 text-sm text-amber-100">
              Voice input isn&apos;t available in this browser — you can still
              type. Use Chrome or Edge to talk out loud.
            </p>
          )}

          <button
            type="button"
            onClick={onStart}
            autoFocus
            className="group mt-8 flex w-full items-center justify-center gap-3 rounded-2xl bg-gradient-to-r from-blue-600 to-cyan-500 py-4 text-lg font-black text-white shadow-[0_20px_50px_-10px_rgba(34,211,238,0.5)] transition hover:scale-[1.02] hover:brightness-110"
          >
            Enter the scene
            <ArrowRight className="h-5 w-5 transition group-hover:translate-x-1" />
          </button>

          <p className="mt-3 text-xs text-slate-500">
            or press <Kbd>Enter</Kbd> · your browser will ask for the microphone
          </p>
        </div>
      </div>
    </div>
  );
}

function Step({
  n,
  title,
  children,
}: {
  n: number;
  title: string;
  children: ReactNode;
}) {
  return (
    <div className="rounded-2xl border border-white/[0.07] bg-white/[0.03] px-2 py-3">
      <div className="mx-auto mb-2 grid h-6 w-6 place-items-center rounded-full bg-white/10 text-[11px] font-bold text-white">
        {n}
      </div>
      <div className="font-semibold text-slate-200">{title}</div>
      <div>{children}</div>
    </div>
  );
}

function SummaryOverlay({
  role,
  turns,
  words,
  natural,
  fixes,
  sessionStart,
  endedAt,
  onClose,
  onRestart,
}: {
  role: Role;
  turns: number;
  words: number;
  natural: number;
  fixes: Message[];
  sessionStart: number | null;
  endedAt: number | null;
  onClose: () => void;
  onRestart: () => void;
}) {
  return (
    <div className="rp-scroll absolute inset-0 z-30 flex items-center justify-center overflow-y-auto bg-[#050816]/80 p-4 backdrop-blur-md">
      <div className="rp-in relative my-auto w-full max-w-xl rounded-[32px] border border-white/10 bg-gradient-to-b from-white/[0.08] to-white/[0.02] p-7 shadow-[0_40px_120px_-20px_rgba(0,0,0,0.8)] sm:p-8">
        <button
          type="button"
          aria-label="Keep talking"
          onClick={onClose}
          className="absolute right-5 top-5 grid h-9 w-9 place-items-center rounded-xl text-slate-400 transition hover:bg-white/10 hover:text-white"
        >
          <X className="h-5 w-5" />
        </button>

        <div className="flex items-center gap-4">
          <div className="grid h-14 w-14 place-items-center rounded-2xl border border-white/15 bg-gradient-to-br from-blue-500/30 to-cyan-400/20 text-3xl">
            {role.avatar}
          </div>
          <div>
            <div className="text-[11px] font-bold uppercase tracking-[0.2em] text-cyan-300">
              Session review
            </div>
            <h2 className="text-2xl font-black">{role.title}</h2>
          </div>
        </div>

        <div className="mt-6 grid grid-cols-2 gap-3 sm:grid-cols-4">
          <SummaryStat
            label="Time"
            value={
              sessionStart && endedAt ? formatClock(endedAt - sessionStart) : "0:00"
            }
          />
          <SummaryStat label="Replies" value={turns} />
          <SummaryStat label="Words" value={words} />
          <SummaryStat label="Natural" value={natural} accent />
        </div>

        <div className="mt-6">
          <div className="mb-3 flex items-center gap-2 text-[11px] font-bold uppercase tracking-[0.18em] text-slate-500">
            <WandSparkles className="h-3.5 w-3.5" />
            Phrases to polish
          </div>

          {fixes.length > 0 ? (
            <div className="rp-scroll max-h-64 space-y-3 overflow-y-auto pr-1">
              {fixes.map((m) => (
                <div
                  key={m.id}
                  className="rounded-2xl border border-white/[0.07] bg-white/[0.03] p-4"
                >
                  <p className="text-sm text-slate-500 line-through decoration-rose-400/50">
                    {m.content}
                  </p>
                  <p className="mt-1 font-medium text-amber-50">
                    {m.correction?.fixed}
                  </p>
                  {m.correction?.explanation && (
                    <p className="mt-1.5 text-xs leading-relaxed text-slate-400">
                      {m.correction.explanation}
                    </p>
                  )}
                </div>
              ))}
            </div>
          ) : (
            <div className="rounded-2xl border border-emerald-400/15 bg-emerald-400/[0.06] p-4 text-sm text-emerald-100">
              {turns > 0
                ? "Nothing to fix — every sentence sounded natural. 🎉"
                : "You haven't replied yet. Hold Space and say something to get feedback."}
            </div>
          )}
        </div>

        <div className="mt-7 grid gap-3 sm:grid-cols-3">
          <button
            type="button"
            onClick={onClose}
            className="rounded-2xl border border-white/10 bg-white/[0.04] py-3 text-sm font-bold text-slate-200 transition hover:bg-white/10"
          >
            Keep talking
          </button>
          <button
            type="button"
            onClick={onRestart}
            className="inline-flex items-center justify-center gap-2 rounded-2xl border border-white/10 bg-white/[0.04] py-3 text-sm font-bold text-slate-200 transition hover:bg-white/10"
          >
            <RotateCcw className="h-4 w-4" />
            Start over
          </button>
          <Link
            href="/role-play"
            className="inline-flex items-center justify-center gap-2 rounded-2xl bg-gradient-to-r from-blue-600 to-cyan-500 py-3 text-sm font-black text-white transition hover:brightness-110"
          >
            New scenario
            <ArrowRight className="h-4 w-4" />
          </Link>
        </div>
      </div>
    </div>
  );
}

function SummaryStat({
  label,
  value,
  accent,
}: {
  label: string;
  value: ReactNode;
  accent?: boolean;
}) {
  return (
    <div
      className={`rounded-2xl border p-4 ${
        accent
          ? "border-emerald-400/20 bg-emerald-400/[0.07]"
          : "border-white/[0.07] bg-white/[0.03]"
      }`}
    >
      <div
        className={`text-2xl font-black tabular-nums ${
          accent ? "text-emerald-300" : ""
        }`}
      >
        {value}
      </div>
      <div className="text-xs text-slate-500">{label}</div>
    </div>
  );
}

function LimitOverlay() {
  return (
    <div className="absolute inset-0 z-40 flex items-center justify-center bg-[#050816]/85 p-4 backdrop-blur-md">
      <div className="rp-in w-full max-w-md rounded-[32px] border border-amber-300/20 bg-gradient-to-b from-amber-300/[0.08] to-white/[0.02] p-8 text-center shadow-[0_40px_120px_-20px_rgba(0,0,0,0.8)]">
        <div className="mx-auto grid h-16 w-16 place-items-center rounded-2xl bg-gradient-to-br from-amber-300 to-orange-500 text-slate-950 shadow-[0_18px_50px_-10px_rgba(251,191,36,0.6)]">
          <Crown className="h-8 w-8" />
        </div>
        <h2 className="mt-6 text-2xl font-black">Today&apos;s roleplay limit reached</h2>
        <p className="mt-3 leading-relaxed text-slate-400">
          You&apos;ve used all of today&apos;s conversations. Upgrade for unlimited
          roleplay, or come back tomorrow to keep practicing.
        </p>
        <div className="mt-7 grid gap-3 sm:grid-cols-2">
          <Link
            href="/role-play"
            className="rounded-2xl border border-white/10 bg-white/[0.04] py-3 text-sm font-bold text-slate-200 transition hover:bg-white/10"
          >
            Back to scenarios
          </Link>
          <Link
            href="/pricing"
            className="rounded-2xl bg-gradient-to-r from-amber-300 to-orange-500 py-3 text-sm font-black text-slate-950 transition hover:brightness-110"
          >
            See plans
          </Link>
        </div>
      </div>
    </div>
  );
}
