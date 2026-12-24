// /images/generations：OpenAI 兼容的生图入口，底层是 Gemini App 的原生 Nano Banana。
// 请求体：{model, prompt, size?, quality?, image?/images?(参考图，data: URL)}
// 响应：{created, data:[{b64_json, mime_type, width, height}], model}

import {
  normalizeImageGenerationRequest,
  runNativeImageGeneration,
  resolveImageQualityRouting,
  MAX_IMAGE_GEN_PROMPT_BYTES,
  MAX_IMAGE_GEN_REFERENCE_IMAGES,
} from '../core/src/gateway/native-image-generation.mjs'

export const IMAGE_MODELS = {
  'nano-banana': { name: 'Nano Banana (App)' },
  'nano-banana-3': { name: 'Nano Banana 3 (App)' },
}

function json(status, obj, headers = {}) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
}

function errorBody(err) {
  const code = err?.code || 'IMAGE_GENERATION_FAILED'
  const message = err?.publicMessage || err?.message || 'image generation failed'
  const status = Number.isInteger(err?.status) && err.status >= 400 ? err.status : 502
  return json(status, { error: { code, message, type: status < 500 ? 'invalid_request_error' : 'api_error' } })
}

export async function handleImageGeneration(getAuth, init = {}) {
  let body
  try {
    body = JSON.parse(typeof init.body === 'string' ? init.body : Buffer.from(init.body ?? '').toString('utf8') || '{}')
  } catch {
    return json(400, { error: { code: 'INVALID_JSON', message: 'request body is not JSON', type: 'invalid_request_error' } })
  }
  // 去掉 magpie 可能带的前缀
  if (typeof body.model === 'string') body.model = body.model.replace(/^gemini-(web|app)\//, '')

  let normalized
  try {
    normalized = normalizeImageGenerationRequest(body, {
      maxPromptBytes: MAX_IMAGE_GEN_PROMPT_BYTES,
      maxReferenceImages: MAX_IMAGE_GEN_REFERENCE_IMAGES,
    })
  } catch (err) {
    return errorBody(err)
  }

  const auth = await getAuth()
  if (!auth?.access) {
    return json(401, { error: { code: 'NATIVE_CREDENTIAL_REQUIRED', message: 'not signed in to Gemini App', type: 'authentication_error' } })
  }

  try {
    const result = await runNativeImageGeneration(auth.access, normalized, {
      signal: init.signal,
      timeoutMs: 180_000,
    })
    const routing = resolveImageQualityRouting(normalized.quality)
    return json(
      200,
      {
        created: result.created,
        model: result.model,
        data: result.images.map((img) => ({
          b64_json: img.data.toString('base64'),
          mime_type: img.mimeType,
          width: img.width,
          height: img.height,
        })),
      },
      { 'x-gemini-image-quality': normalized.quality, 'x-gemini-image-quality-routing': routing.routingLabel },
    )
  } catch (err) {
    return errorBody(err)
  }
}
