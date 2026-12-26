import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { APICallError, createGateway, generateImage, generateSpeech, transcribe as aiTranscribe, type ImageModel, type SpeechModel, type TranscriptionModel } from "ai";
import { definePlugin, every, fail, toFailure } from "#kernel";
import { assets, detectMediaMime } from "#contracts/assets";
import { image } from "#contracts/image";
import { speech, type SpeechFormat } from "#contracts/speech";
import { MAX_TRANSCRIBE_BYTES, transcribe } from "#contracts/transcribe";
import { cleanWith, describeUpstreamError, effectiveProviderUrl, errorChain, parseModelRef, readSource, resolveProviderAuth, temporary, type ModelsConfig, type ModelsSource, type ProviderType, type SavedKey } from "../models/index.ts";

export type MediaProviderType = ProviderType;
export type MediaModelsConfig = Pick<ModelsConfig, "providers" | "text">;
export type MediaSavedKey = SavedKey;
export type MediaModelsSource =
  | MediaModelsConfig
  | (() => { config?: MediaModelsConfig; keys?: Record<string, MediaSavedKey>; fetch?: typeof fetch; scrub?: (text: string) => string; signal?: AbortSignal });

export type MediaAssetSink = {
  reserve(input: { kind: "image" | "audio"; label?: string; tags?: string[]; gameId?: string }): { id: string } | Promise<{ id: string }>;
  put(input: { id?: string; kind: "image" | "audio"; mime: string; data: string; label?: string; tags?: string[]; gameId?: string }): { id: string } | Promise<{ id: string }>;
  fail(input: { id: string; reason: string }): unknown | Promise<unknown>;
};

const SPEECH_TIMEOUT = 60_000, TRANSCRIBE_TIMEOUT = 60_000, IMAGE_TIMEOUT = 120_000;
const MAX_SPEECH_BYTES = 15 * 1024 * 1024, MAX_IMAGE_BYTES = 5 * 1024 * 1024, MAX_IMAGE_HTTP_BYTES = Math.ceil((MAX_IMAGE_BYTES * 4) / 3) + 256 * 1024;
const EMOTION_HINTS: Readonly<Record<string, string>> = {
  whisper: "Speak softly in a quiet, hushed whisper.", tense: "Speak with restrained urgency and tension.",
  angry: "Speak with sharp anger and intensity.", sad: "Speak slowly with quiet sorrow.",
  warm: "Speak gently with warmth and reassurance.", excited: "Speak brightly with lively enthusiasm.",
  calm: "Speak calmly and steadily.", sigh: "Begin with a soft weary sigh and speak gently.",
};
const detectMedia = (kind: "audio" | "image") => (bytes: Uint8Array): string | null => { const hit = detectMediaMime(bytes); return hit?.kind === kind ? hit.mime : null; };
const readMediaSource = (source: MediaModelsSource) => readSource(source as ModelsSource) as { config?: MediaModelsConfig; keys?: Record<string, MediaSavedKey>; fetch?: typeof fetch; scrub?: (text: string) => string; signal?: AbortSignal };

const cappedFetch = (base: typeof fetch | undefined, limit: number): typeof fetch => async (input, init) => {
  const res = await (base ?? fetch)(input, init);
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > limit) { void res.body?.cancel().catch(() => {}); throw fail("save_too_large", `Response exceeds ${limit} byte limit`); }
  if (!res.body) return res;
  const reader = res.body.getReader();
  let seen = 0;
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await reader.read();
      if (done) return controller.close();
      if ((seen += value.byteLength) > limit) { void reader.cancel().catch(() => {}); return controller.error(fail("save_too_large", `Response exceeds ${limit} byte limit`)); }
      controller.enqueue(value);
    },
    cancel: (reason) => reader.cancel(reason),
  });
  return new Response(stream, { status: res.status, statusText: res.statusText, headers: res.headers });
};

type AdapterInit = { name: string; baseURL: string; apiKey?: string; fetch?: typeof fetch };
type MediaAdapter = { speech?: (m: string) => SpeechModel; transcribe?: (m: string) => TranscriptionModel; image?: (m: string) => ImageModel };

/** Extensible vendor adapter registry keyed by provider type; third-party plugins may also replace speech@1/transcribe@1/image@1 directly. */
function makeMediaAdapter(type: MediaProviderType, init: AdapterInit): MediaAdapter {
  if (type === "openai") {
    const p = createOpenAI({ ...init, apiKey: init.apiKey ?? "" });
    return { speech: (m) => p.speech(m), transcribe: (m) => p.transcription(m), image: (m) => p.imageModel(m) };
  }
  if (type === "openai-compatible") {
    const oai = createOpenAI({ ...init, apiKey: init.apiKey ?? "" });
    const compat = createOpenAICompatible(init);
    return { speech: (m) => oai.speech(m), transcribe: (m) => oai.transcription(m), image: (m) => compat.imageModel(m) };
  }
  if (type === "google") {
    const p = createGoogleGenerativeAI({ ...init, apiKey: init.apiKey ?? "" });
    return { image: (m) => p.imageModel(m) };
  }
  if (type === "vercel") {
    const p = createGateway({ baseURL: init.baseURL, apiKey: init.apiKey || (() => ""), fetch: init.fetch });
    return { speech: (m) => p.speechModel(m), transcribe: (m) => p.transcriptionModel(m), image: (m) => p.imageModel(m) };
  }
  return {};
}

function resolveMediaTarget<K extends keyof MediaAdapter>(
  config: MediaModelsConfig, keys: Record<string, MediaSavedKey>, role: "speech" | "transcribe" | "image",
  purpose: string, capability: K, fetchImpl?: typeof fetch,
): { name: string; apiKey?: string; type: MediaProviderType; model: ReturnType<NonNullable<MediaAdapter[K]>> } {
  if (!Object.hasOwn(config.text, role) || !config.text[role]) throw fail("unavailable", `No model is configured for "${role}"`);
  const name = Object.hasOwn(config.text, purpose) ? config.text[purpose] : undefined;
  if (!name) throw fail("unavailable", `No model is configured for "${purpose}"`);
  const parsed = parseModelRef(name, config.providers);
  if (!parsed) throw fail("unavailable", `"${name}" for "${purpose}" does not start with a known provider`);
  const provider = config.providers[parsed.providerName]!, type = provider.type ?? "openai-compatible";
  const baseURL = effectiveProviderUrl(provider);
  if (!baseURL) throw fail("unavailable", `The provider "${parsed.providerName}" requires a url`);
  const { apiKey, missingEnv } = resolveProviderAuth(parsed.providerName, provider, keys);
  if (missingEnv !== undefined) throw fail("unavailable", `The provider "${parsed.providerName}" needs the environment variable ${missingEnv}`);
  const build = makeMediaAdapter(type, { name: parsed.providerName, baseURL, apiKey, fetch: fetchImpl })[capability];
  if (!build) throw fail("unavailable", `Provider type "${type}" does not support ${role === "image" ? "image generation" : role}`);
  return { name, apiKey, type, model: build(parsed.modelId) as ReturnType<NonNullable<MediaAdapter[K]>> };
}

const mediaErrorCode = (error: unknown, aborted?: boolean) => {
  if (aborted) return "cancelled";
  const code = toFailure(error).code, cause = error instanceof Error && error.cause ? toFailure(error.cause).code : undefined;
  return code === "save_too_large" || code === "invalid_input" ? code : cause === "save_too_large" || cause === "invalid_input" ? cause : "unavailable";
};

function resolveSpeechInstructions(emotion?: string, instructions?: string): string | undefined {
  const hint = emotion ? EMOTION_HINTS[emotion.trim().toLowerCase()] : undefined;
  const custom = instructions?.trim();
  if (hint && custom) return custom.toLowerCase().includes(hint.toLowerCase()) ? custom : `${hint} ${custom}`.slice(0, 300);
  return custom || hint;
}

const isStrictBadRequest = (error: unknown) => errorChain(error).some((e) => APICallError.isInstance(e) && (e.statusCode === 400 || e.statusCode === 422));

type MediaOptions = { fetch?: typeof fetch; timeout?: number; signal?: AbortSignal; assets?: MediaAssetSink; allowAsync?: boolean; reserveBefore?: boolean };
type MediaSpec<M> = {
  kind: "audio" | "image"; empty: string; maxBytes: number; defaultTimeout: number; label?: string; tags?: string[]; gameId?: string; async?: boolean;
  resolve: (config: MediaModelsConfig, keys: Record<string, MediaSavedKey>, fetchImpl?: typeof fetch) => { name: string; apiKey?: string; type: MediaProviderType; model: M };
  produce: (model: M, abortSignal: AbortSignal, type: MediaProviderType) => Promise<Uint8Array>;
  detect: (bytes: Uint8Array) => string | null;
};

async function runMedia<M>(source: MediaModelsSource, spec: MediaSpec<M>, options: MediaOptions) {
  const { config, keys = {}, fetch: sourceFetch, scrub } = readMediaSource(source);
  if (!config) throw fail("unavailable", spec.empty);
  const cleanBase = cleanWith(scrub);
  let target: { name: string; apiKey?: string; type: MediaProviderType; model: M };
  try { target = spec.resolve(config, keys, options.fetch ?? sourceFetch); }
  catch (error) { const f = toFailure(error); throw fail(f.code === "internal" ? "unavailable" : f.code, cleanBase(f.message)); }
  if (options.signal?.aborted) throw fail("cancelled", "Stopped");
  const label = spec.label?.trim().slice(0, 120) || undefined, tags = spec.tags?.length ? spec.tags : undefined;
  const doAsync = Boolean(spec.async && options.assets && options.allowAsync);
  const reserved = options.assets && (doAsync || options.reserveBefore !== false) ? await options.assets.reserve({ kind: spec.kind, label, ...(tags ? { tags } : {}), gameId: spec.gameId }) : undefined;
  const finish = async (): Promise<{ mime: string; base64: string; asset?: string }> => {
    const timeout = AbortSignal.timeout(options.timeout ?? spec.defaultTimeout);
    const abortSignal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
    try {
      const bytes = await spec.produce(target.model, abortSignal, target.type);
      if (bytes.length > spec.maxBytes) throw fail("save_too_large", `Asset exceeds ${spec.maxBytes} byte limit`);
      const mime = spec.detect(bytes);
      if (!mime) throw fail("unavailable", `${target.name} returned unsupported ${spec.kind}`);
      const base64 = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
      if (!options.assets) return { mime, base64 };
      const saved = await options.assets.put({ ...(reserved ? { id: reserved.id } : { label, ...(tags ? { tags } : {}), gameId: spec.gameId }), kind: spec.kind, mime, data: base64 });
      return { mime, base64, asset: reserved?.id ?? saved.id };
    } catch (error) {
      const d = describeUpstreamError(error, abortSignal), cleaned = cleanWith(scrub, target.apiKey)(d.startsWith(`${target.name} `) ? d : `${target.name} failed: ${d}`);
      if (reserved && options.assets) try { await options.assets.fail({ id: reserved.id, reason: cleaned.slice(0, 300) }); } catch {}
      throw fail(mediaErrorCode(error, options.signal?.aborted), cleaned, { retryable: !abortSignal.aborted && temporary(error) });
    }
  };
  if (doAsync && reserved) return { model: target.name, asset: reserved.id, pending: true, done: finish().then(() => {}, () => {}) };
  const { mime, base64, asset } = await finish();
  return asset ? { model: target.name, asset, pending: false, mime } : { model: target.name, pending: false, mime, base64 };
}

export function synthesizeSpeech(
  source: MediaModelsSource,
  input: { text: string; voice?: string; format?: SpeechFormat; emotion?: string; instructions?: string; speed?: number; language?: string; purpose?: string; label?: string; gameId?: string },
  options: MediaOptions = {},
): Promise<{ model: string; mime: string; asset?: string; audioBase64?: string }> {
  const instructions = resolveSpeechInstructions(input.emotion, input.instructions);
  return runMedia(source, {
    kind: "audio", empty: "No speech model is configured", maxBytes: MAX_SPEECH_BYTES, defaultTimeout: SPEECH_TIMEOUT,
    label: input.label ?? input.text, gameId: input.gameId,
    resolve: (c, k, f) => resolveMediaTarget(c, k, "speech", input.purpose ?? "speech", "speech", cappedFetch(f, MAX_SPEECH_BYTES)),
    detect: detectMedia("audio"),
    produce: async (m, abortSignal, type) => {
      const base = { model: m, text: input.text, maxRetries: 0, abortSignal, ...(input.voice && { voice: input.voice }), ...(input.format && { outputFormat: input.format }), ...(input.language && { language: input.language }) };
      const expressive = Boolean(instructions || input.speed !== undefined);
      try {
        return (await generateSpeech({ ...base, ...(instructions && { instructions }), ...(input.speed !== undefined && { speed: input.speed }) })).audio.uint8Array;
      } catch (error) {
        // Some strict OpenAI-compatible TTS gateways reject `instructions` or `speed` with 400/422; degrade cleanly once.
        if (type === "openai-compatible" && expressive && !abortSignal.aborted && isStrictBadRequest(error)) {
          return (await generateSpeech(base)).audio.uint8Array;
        }
        throw error;
      }
    },
  }, options).then((out) => ({ model: out.model, mime: out.mime!, ...(out.asset ? { asset: out.asset } : { audioBase64: out.base64 }) }));
}

export async function transcribeAudio(
  source: MediaModelsSource,
  input: { audio: Uint8Array; mime?: string; language?: string; prompt?: string; purpose?: string },
  options: { fetch?: typeof fetch; timeout?: number; signal?: AbortSignal } = {},
): Promise<{ model: string; text: string; language?: string }> {
  if (input.audio.byteLength === 0) throw fail("invalid_input", "Audio recording is empty");
  if (input.audio.byteLength > MAX_TRANSCRIBE_BYTES) throw fail("save_too_large", `Audio exceeds ${MAX_TRANSCRIBE_BYTES} byte limit`);
  const detected = detectMedia("audio")(input.audio);
  if (!detected) throw fail("invalid_input", "Unsupported audio format");
  const declared = input.mime?.split(";")[0]?.trim().toLowerCase();
  if (declared && declared !== "application/octet-stream" && declared !== detected && !(declared === "audio/x-wav" && detected === "audio/wav") && !(declared === "audio/x-m4a" && detected === "audio/mp4"))
    throw fail("invalid_input", `Audio content (${detected}) does not match declared type (${declared})`);
  const { config, keys = {}, fetch: sourceFetch, scrub, signal: sourceSignal } = readMediaSource(source);
  if (!config) throw fail("unavailable", "No transcription model is configured");
  const cleanBase = cleanWith(scrub);
  let target: ReturnType<typeof resolveMediaTarget<"transcribe">>;
  try { target = resolveMediaTarget(config, keys, "transcribe", input.purpose ?? "transcribe", "transcribe", options.fetch ?? sourceFetch); }
  catch (error) { const f = toFailure(error); throw fail(f.code === "internal" ? "unavailable" : f.code, cleanBase(f.message)); }
  const clean = cleanWith(scrub, target.apiKey);
  const timeout = AbortSignal.timeout(options.timeout ?? TRANSCRIBE_TIMEOUT);
  const abortSignal = AbortSignal.any([timeout, ...(options.signal ? [options.signal] : []), ...(sourceSignal ? [sourceSignal] : [])]);
  try {
    const oaiOpts = { ...(input.language && { language: input.language.split("-")[0] }), ...(input.prompt && { prompt: input.prompt }) };
    const out = await aiTranscribe({
      model: target.model, audio: input.audio, maxRetries: 0, abortSignal,
      ...(Object.keys(oaiOpts).length > 0 && (target.type === "openai" || target.type === "openai-compatible") ? { providerOptions: { openai: oaiOpts } } : {}),
    });
    return { model: target.name, text: clean(out.text.trim()), ...(out.language ? { language: out.language } : {}) };
  } catch (error) {
    const d = describeUpstreamError(error, abortSignal);
    throw fail(mediaErrorCode(error, options.signal?.aborted), clean(d.startsWith(`${target.name} `) ? d : `${target.name} failed: ${d}`), { retryable: !abortSignal.aborted && temporary(error) });
  }
}

export function generatePicture(
  source: MediaModelsSource,
  input: { prompt: string; size?: string; aspectRatio?: string; purpose?: string; label?: string; tags?: string[]; gameId?: string; async?: boolean },
  options: MediaOptions = {},
): Promise<{ model: string; asset?: string; pending: boolean; mime?: string; imageBase64?: string; done?: Promise<void> }> {
  return runMedia(source, {
    kind: "image", empty: "No image model is configured", maxBytes: MAX_IMAGE_BYTES, defaultTimeout: IMAGE_TIMEOUT,
    label: input.label ?? input.prompt, tags: input.tags, gameId: input.gameId, async: input.async,
    resolve: (c, k, f) => resolveMediaTarget(c, k, "image", input.purpose ?? "image", "image", cappedFetch(f, MAX_IMAGE_HTTP_BYTES)),
    detect: detectMedia("image"),
    produce: async (m, abortSignal) => (await generateImage({ model: m, prompt: input.prompt, maxRetries: 0, abortSignal, ...(input.size && { size: input.size as `${number}x${number}` }), ...(input.aspectRatio && { aspectRatio: input.aspectRatio as `${number}:${number}` }) })).image.uint8Array,
  }, options).then((out) => ({ model: out.model, pending: out.pending, ...(out.asset && { asset: out.asset }), ...(out.mime && { mime: out.mime }), ...(out.base64 && { imageBase64: out.base64 }), ...(out.done && { done: out.done }) }));
}

/** Host provider for multimodal media contracts (`speech@1`, `transcribe@1`, `image@1`). */
export function mediaModels(
  source: MediaModelsSource,
  options: { fetch?: typeof fetch; timeout?: number; assets?: MediaAssetSink; shutdownSignal?: AbortSignal; trackJob?: (done: Promise<unknown>) => void } = {},
) {
  return definePlugin({ id: "official.media-models", scope: "host", uses: { assets: every(assets) } })
    .provide(speech, {
      speak: (input, ctx) => synthesizeSpeech(source, input, { fetch: options.fetch, timeout: options.timeout, signal: ctx.signal, assets: options.assets ?? ctx.use?.assets?.[0], reserveBefore: false }),
    })
    .provide(transcribe, {
      transcribe: (input, ctx) => {
        const cleaned = input.audioBase64.replace(/\s+/g, "");
        if (!cleaned || cleaned.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) throw fail("invalid_input", "Invalid base64 audio");
        const audio = Buffer.from(cleaned, "base64");
        return transcribeAudio(source, { audio, mime: input.mime, language: input.language, prompt: input.prompt, purpose: input.purpose }, { fetch: options.fetch, timeout: options.timeout, signal: ctx.signal });
      },
    })
    .provide(image, {
      async generate(input, ctx) {
        const sink = options.assets ?? ctx.use?.assets?.[0], bg = Boolean(options.assets && input.async);
        const { done, ...out } = await generatePicture(source, input, {
          fetch: options.fetch, timeout: options.timeout, signal: bg ? options.shutdownSignal : ctx.signal, assets: sink, allowAsync: Boolean(options.assets), reserveBefore: false,
        });
        if (done) options.trackJob?.(done);
        return out;
      },
    });
}
