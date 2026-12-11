import { GoogleGenAI } from '@google/genai';
import type { Concept, GenerationResult } from './constants';
import { validateSVG } from './validator';

/**
 * Free Gemini models to try, in order. The first one the API accepts is used
 * for every request; the others are fallbacks for keys that cannot reach a
 * particular model (some models are restricted to accounts that already used
 * them, and new models are rolled out in stages).
 *
 * Override the primary model with the GEMINI_MODEL environment variable.
 */
const MODEL_FALLBACKS = [
  process.env.GEMINI_MODEL ?? 'gemini-3.5-flash-lite',
  'gemini-3.6-flash',
  'gemini-3.8-flash',
  'gemini-4-hydrogen',
  'gemini-2.5-flash-lite',
].filter(Boolean);

/**
 * Published paid-tier price per 1M tokens (USD), per model.
 *
 * Free-tier requests cost $0, but the pricing is used so the dashboard shows a
 * meaningful "what would this cost on the paid tier" number. Because the
 * fallback chain can settle on different models, the price is looked up per
 * model instead of being a single global constant.
 *
 * Source: https://ai.google.dev/gemini-api/docs/pricing
 */
const MODEL_PRICES: Record<string, { input: number; output: number }> = {
  'gemini-3.5-flash-lite': { input: 0.3, output: 2.5 },
  'gemini-3.6-flash': { input: 0.75, output: 3.75 },
  'gemini-3.8-flash': { input: 0.75, output: 3.75 },
  'gemini-4-hydrogen': { input: 1.5, output: 7.5 },
  'gemini-2.5-flash-lite': { input: 0.1, output: 0.4 },
};

const API_RETRY_LIMIT = 3; // "wait and try again, up to 3 times" for 429 / 503
const VALIDATION_RETRY_LIMIT = 1; // "if a check fails, retry once"
const BASE_BACKOFF_MS = 2000;

function getApiKey(): string {
  const key = process.env.GOOGLE_GENERATIVE_AI_API_KEY?.trim();
  if (!key) {
    throw new Error(
      'GOOGLE_GENERATIVE_AI_API_KEY is not set. Add it to .env.local (or your host’s environment variables) and restart the app.'
    );
  }
  return key;
}

function buildPrompt(concept: Concept, failureReason?: string): string {
  return `Create an animated SVG diagram for a UK GCSE science lesson.

Concept: ${concept.subject}
Topic text: ${concept.text}

Requirements:
1. Output ONLY the SVG source code. Start with <svg and end with </svg>.
2. Do NOT wrap the output in markdown code fences and do NOT add any commentary.
3. The root element must include xmlns="http://www.w3.org/2000/svg" and a viewBox attribute.
4. Every drawn element must sit completely inside the viewBox.
5. Include a <title> element describing the diagram.
6. Include at least 3 <text> elements labelling the important parts of the diagram.
7. Include at least one animation, either a SMIL element (<animate>, <animateTransform>) or a <style> block using CSS @keyframes.
8. Keep the colour palette clean and high contrast so it is readable on a whiteboard.
9. Do not include <script> elements, inline on* event handlers or foreignObject elements.
${
  failureReason
    ? `\nIMPORTANT: your previous attempt was rejected by our validator because: ${failureReason}\nFix that specific problem in your new answer.`
    : ''
}`;
}

/** Strips markdown fences that Gemini sometimes adds around the SVG. */
function cleanSvg(raw: string): string {
  let svg = raw.trim();

  const fence = svg.match(/^```(?:svg|xml|html)?\s*([\s\S]*?)\s*```$/i);
  if (fence) {
    svg = fence[1].trim();
  }

  // Remove any leading prose before the first <svg and trailing content after the last </svg>.
  const start = svg.indexOf('<svg');
  const end = svg.lastIndexOf('</svg>');
  if (start !== -1 && end !== -1 && end > start) {
    svg = svg.slice(start, end + '</svg>'.length);
  }

  return svg;
}

interface AttemptContext {
  validationRetries: number;
  apiRetries: number;
  modelIndex: number;
  failureReason?: string;
}

async function requestSvg(
  concept: Concept,
  context: AttemptContext
): Promise<{ svg: string; modelName: string; inputTokens: number; outputTokens: number }> {
  const genAI = new GoogleGenAI({ apiKey: getApiKey() });
  const modelName = MODEL_FALLBACKS[context.modelIndex];

  const response = await genAI.models.generateContent({
    model: modelName,
    contents: buildPrompt(concept, context.failureReason),
  });

  const text = response.text ?? '';

  return {
    svg: cleanSvg(text),
    modelName,
    inputTokens: response.usageMetadata?.promptTokenCount ?? 0,
    outputTokens: response.usageMetadata?.candidatesTokenCount ?? 0,
  };
}

/** Waits for `ms` milliseconds. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: number })?.status;
  return typeof status === 'number' ? status : undefined;
}

function messageOf(error: unknown): string {
  return String((error as { message?: string })?.message ?? '');
}

function isRetryableStatus(error: unknown): boolean {
  const status = statusOf(error);
  return status === 429 || status === 503;
}

/**
 * True when the error means "this model cannot be used with this key".
 *
 * A 404 always means that. A 400 only does when it mentions the model: a 400
 * is also what an invalid API key produces, and cycling through the whole
 * fallback chain for a bad key would only hide the real problem.
 */
function isModelUnavailable(error: unknown): boolean {
  const status = statusOf(error);

  if (status === 404) return true;

  if (status === 400) {
    return /not found for API version|not supported for generateContent|models\/[^"']*not found/i.test(
      messageOf(error)
    );
  }

  return false;
}

/**
 * Turns the Gemini SDK error into one readable line.
 *
 * The SDK puts the whole raw JSON error payload into `error.message`, which is
 * not something you want to show a reviewer in the browser.
 */
function describeError(error: unknown): Error {
  if (!(error instanceof Error)) return new Error(String(error));

  try {
    const payload = JSON.parse(error.message) as {
      error?: { message?: string; status?: string };
    };
    const apiMessage = payload.error?.message;
    const apiStatus = payload.error?.status;

    if (apiMessage) {
      return new Error(
        `Gemini API error${apiStatus ? ` (${apiStatus})` : ''}: ${apiMessage}`
      );
    }
  } catch {
    // Not a JSON payload - the original message is already readable.
  }

  return error;
}

/**
 * Part A core: ask the model for one animated SVG, validate it in code and
 * retry once (telling the model why) if a check fails.
 */
export async function generateDiagram(concept: Concept): Promise<GenerationResult> {
  let validationRetries = 0;
  let apiRetries = 0;
  let modelIndex = 0;
  let failureReason: string | undefined;

  while (true) {
    try {
      const { svg, modelName, inputTokens, outputTokens } = await requestSvg(concept, {
        validationRetries,
        apiRetries,
        modelIndex,
        failureReason,
      });

      const validation = validateSVG(svg);

      const price = MODEL_PRICES[modelName] ?? MODEL_PRICES['gemini-3.5-flash-lite'];
      const cost =
        (inputTokens / 1_000_000) * price.input + (outputTokens / 1_000_000) * price.output;

      const buildResult = (): GenerationResult => ({
        conceptId: concept.id,
        subject: concept.subject,
        svg,
        modelName,
        inputTokens,
        outputTokens,
        cost,
        retries: validationRetries + apiRetries,
        validation,
        status: 'pending',
      });

      if (validation.valid) {
        return buildResult();
      }

      if (validationRetries < VALIDATION_RETRY_LIMIT) {
        validationRetries += 1;
        failureReason = validation.error;
        console.warn(
          `[${concept.subject}] Validation failed (${validation.error}). Retrying once with the reason.`
        );
        continue;
      }

      // The retry also failed: return the result so the reviewer can see which
      // checks did not pass instead of silently dropping the diagram.
      return buildResult();
    } catch (error) {
      if (isModelUnavailable(error) && modelIndex < MODEL_FALLBACKS.length - 1) {
        modelIndex += 1;
        console.warn(
          `[${concept.subject}] Model unavailable, falling back to ${MODEL_FALLBACKS[modelIndex]}.`
        );
        continue;
      }

      if (isRetryableStatus(error) && apiRetries < API_RETRY_LIMIT) {
        apiRetries += 1;
        const waitMs = BASE_BACKOFF_MS * 2 ** (apiRetries - 1);
        console.warn(
          `[${concept.subject}] API error (${statusOf(error)}). Waiting ${waitMs}ms before retry ${apiRetries}/${API_RETRY_LIMIT}.`
        );
        await sleep(waitMs);
        continue;
      }

      throw describeError(error);
    }
  }
}
