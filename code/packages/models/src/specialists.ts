import {
  createHttpStatusError,
  ModelSlotRunner,
  resolveSlotRunner,
  type ModelSlotRunnerContext,
  type RoleTarget,
} from './slotRunner.js';

export type SpeechTranscriptionResult = {
  text: string;
  model: string;
};

export type SpeechSynthesisResult = {
  audio: Buffer;
  contentType: string;
  model: string;
};

/**
 * Extracts text from an image buffer via the configured `ocr` role (OpenAI-compatible
 * vision chat completions). Fails open (returns null) if disabled or unavailable.
 */
export async function extractTextWithOcr(
  buffer: Buffer,
  mimeType: string,
  runnerOrContext: ModelSlotRunner | ModelSlotRunnerContext,
): Promise<string | null> {
  const runner = resolveSlotRunner(runnerOrContext);
  const slot = runner.getRoleSlot('ocr');
  if (!slot?.enabled || slot.targets.length === 0) {
    return null;
  }

  const dataUrl = `data:${mimeType};base64,${buffer.toString('base64')}`;
  const ordered = await runner.orderedCandidates('ocr', slot.targets, 30_000);

  return runner.runEntries(
    ordered.map((target) => ({ role: 'ocr', target })),
    30_000,
    async ({ endpoint, fetchFn }) => {
      const res = await fetchFn(`${endpoint.baseURL}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...endpoint.headers,
        },
        body: JSON.stringify({
          model: endpoint.modelKey,
          temperature: 0,
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: 'Extract all visible text, tables, and structured information from this image verbatim in clean Markdown. Output only the extracted text.',
                },
                {
                  type: 'image_url',
                  image_url: { url: dataUrl },
                },
              ],
            },
          ],
        }),
        signal: AbortSignal.timeout(endpoint.timeoutMs),
      });

      if (!res.ok) {
        throw createHttpStatusError(res);
      }

      const payload = (await res.json()) as any;
      const text = payload?.choices?.[0]?.message?.content;
      if (typeof text === 'string' && text.trim()) {
        return text.trim();
      }
      throw new Error('Empty OCR response');
    },
    ({ target }, err) => {
      console.warn(
        `OCR target "${target.modelKey}" failed (fail-open):`,
        err instanceof Error ? err.message : err,
      );
    },
  );
}

/**
 * Transcribes audio via the `stt` role (`/audio/transcriptions`), falling back
 * to `audioUnderstanding` if configured. Fails open (returns null) if unavailable.
 */
export async function transcribeAudio(
  buffer: Buffer,
  filename: string,
  mimeType: string,
  runnerOrContext: ModelSlotRunner | ModelSlotRunnerContext,
): Promise<SpeechTranscriptionResult | null> {
  const runner = resolveSlotRunner(runnerOrContext);
  const sttSlot = runner.getRoleSlot('stt');
  const audioSlot = runner.getRoleSlot('audioUnderstanding');
  const candidates: { role: string; target: RoleTarget }[] = [];

  if (sttSlot?.enabled && sttSlot.targets.length > 0) {
    for (const target of await runner.orderedCandidates(
      'stt',
      sttSlot.targets,
      45_000,
    )) {
      candidates.push({ role: 'stt', target });
    }
  }
  if (audioSlot?.enabled && audioSlot.targets.length > 0) {
    for (const target of await runner.orderedCandidates(
      'audioUnderstanding',
      audioSlot.targets,
      45_000,
    )) {
      candidates.push({ role: 'audioUnderstanding', target });
    }
  }

  if (candidates.length === 0) {
    return null;
  }

  return runner.runEntries(
    candidates,
    45_000,
    async ({ endpoint, fetchFn }) => {
      const form = new FormData();
      const blob = new Blob([new Uint8Array(buffer)], {
        type: mimeType || 'audio/mpeg',
      });
      form.append('file', blob, filename || 'audio.webm');
      form.append('model', endpoint.modelKey);

      const res = await fetchFn(`${endpoint.baseURL}/audio/transcriptions`, {
        method: 'POST',
        headers: endpoint.headers,
        body: form,
        signal: AbortSignal.timeout(endpoint.timeoutMs),
      });

      if (!res.ok) {
        throw createHttpStatusError(res);
      }

      const payload = (await res.json()) as any;
      const text = payload?.text;
      if (typeof text === 'string' && text.trim()) {
        return { text: text.trim(), model: endpoint.modelKey };
      }
      throw new Error('Empty transcription response');
    },
    ({ target }, err) => {
      console.warn(
        `STT target "${target.modelKey}" failed (fail-open):`,
        err instanceof Error ? err.message : err,
      );
    },
  );
}

/** Alias for {@link transcribeAudio}. */
export const transcribeAudioWithStt = transcribeAudio;

export function sanitizeSpeechText(raw: string): string {
  return raw
    .replace(/<think>[\s\S]*?<\/think>/gi, ' ')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/\[(\d+)\]/g, '')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/[*_`#>~]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 4096);
}

/**
 * Synthesizes speech via the `tts` role (`/audio/speech`).
 * Defaults to `response_format: 'wav'` with automatic retry to `'mp3'` if
 * an upstream backend rejects `'wav'`. Fails open (returns null).
 */
export async function synthesizeSpeech(
  text: string,
  voiceOrRunner: string | ModelSlotRunner | ModelSlotRunnerContext,
  maybeRunner?: ModelSlotRunner | ModelSlotRunnerContext,
): Promise<SpeechSynthesisResult | null> {
  const voice = typeof voiceOrRunner === 'string' ? voiceOrRunner : 'alloy';
  const runnerInput =
    typeof voiceOrRunner === 'string' ? maybeRunner : voiceOrRunner;
  if (!runnerInput) {
    throw new Error('synthesizeSpeech requires a ModelSlotRunner or context');
  }

  const runner = resolveSlotRunner(runnerInput);
  const slot = runner.getRoleSlot('tts');
  const cleaned = sanitizeSpeechText(text);
  if (!slot?.enabled || slot.targets.length === 0 || !cleaned) {
    return null;
  }

  const ordered = await runner.orderedCandidates('tts', slot.targets, 60_000);

  return runner.runEntries(
    ordered.map((target) => ({ role: 'tts', target })),
    60_000,
    async ({ endpoint, fetchFn }) => {
      const requestSpeech = (format: 'wav' | 'mp3') =>
        fetchFn(`${endpoint.baseURL}/audio/speech`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...endpoint.headers,
          },
          body: JSON.stringify({
            model: endpoint.modelKey,
            input: cleaned,
            voice,
            response_format: format,
          }),
          signal: AbortSignal.timeout(endpoint.timeoutMs),
        });

      let format: 'wav' | 'mp3' = 'wav';
      let res = await requestSpeech(format);

      if (!res.ok && (res.status === 400 || res.status === 422)) {
        const errBody = await res.text().catch(() => '');
        if (/mp3|mpeg|response_format|format/i.test(errBody)) {
          format = 'mp3';
          res = await requestSpeech(format);
        } else {
          throw new Error(
            `HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 160)}` : ''}`,
          );
        }
      }

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        throw new Error(
          `HTTP ${res.status}${errBody ? `: ${errBody.slice(0, 160)}` : ''}`,
        );
      }

      const arr = await res.arrayBuffer();
      const contentType =
        res.headers.get('content-type') ||
        (format === 'wav' ? 'audio/wav' : 'audio/mpeg');
      return {
        audio: Buffer.from(arr),
        contentType,
        model: endpoint.modelKey,
      };
    },
    ({ target }, err) => {
      console.warn(
        `TTS target "${target.modelKey}" failed (fail-open):`,
        err instanceof Error ? err.message : err,
      );
    },
  );
}
