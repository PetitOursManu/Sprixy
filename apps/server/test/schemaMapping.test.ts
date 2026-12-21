import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { analyzeSchemas, buildMappedInput, falSchemaSet, isValidEndpointId, mappedOutputUrls, type SchemaSet } from '../src/providers/schemaMapping.js';

const here = path.dirname(fileURLToPath(import.meta.url));

/** Real fal.ai model descriptions (GET /v1/models?expand=openapi-3.0), trimmed of prose. */
function fixture(name: string) {
  const m = JSON.parse(readFileSync(path.join(here, 'fixtures/fal', `${name}.json`), 'utf8'));
  const set = falSchemaSet(m.openapi)!;
  return { set, meta: { endpoint: m.endpoint_id, name: m.metadata.display_name, category: m.metadata.category, tags: m.metadata.tags } };
}

describe('fal schema analysis (real schemas)', () => {
  it('text-to-image: Z-Image Turbo', () => {
    const { set, meta } = fixture('fal-ai_z-image_turbo');
    const a = analyzeSchemas(set, meta);
    expect(a.incompatible).toBeNull();
    expect(a.capabilities).toEqual(['txt2img']);
    expect(a.mapping).toMatchObject({ prompt: 'prompt', seed: 'seed', size: { kind: 'object', field: 'image_size' }, numImages: { field: 'num_images', max: 4 }, outputFormat: { field: 'output_format', value: 'png' }, output: { kind: 'images', field: 'images' } });
    expect(a.choices).toEqual([]);
  });

  it('multi-reference edit: FLUX.2 klein 9B edit (image_urls)', () => {
    const { set, meta } = fixture('fal-ai_flux-2_klein_9b_edit');
    const a = analyzeSchemas(set, meta);
    expect(a.capabilities).toEqual(['edit']);
    expect(a.mapping!.image).toMatchObject({ field: 'image_urls', list: true, required: true });
  });

  it('edit with an aspect ratio instead of a size: nano-banana edit', () => {
    const { set, meta } = fixture('fal-ai_nano-banana_edit');
    const a = analyzeSchemas(set, meta);
    expect(a.capabilities).toEqual(['edit']);
    expect(a.mapping!.size).toMatchObject({ kind: 'aspect', field: 'aspect_ratio' });
    const input = buildMappedInput(a.mapping!, { prompt: 'p', imageUrls: ['https://x/a.png'], width: 64, height: 128, numImages: 2 });
    expect(input).toMatchObject({ prompt: 'p', image_urls: ['https://x/a.png'], num_images: 2, output_format: 'png' });
    expect(['9:16', '2:3']).toContain(input.aspect_ratio);
  });

  it('image-to-image with strength: Z-Image Turbo i2i', () => {
    const { set, meta } = fixture('fal-ai_z-image_turbo_image-to-image');
    const a = analyzeSchemas(set, meta);
    expect(a.capabilities).toEqual(['img2img']);
    expect(a.mapping).toMatchObject({ image: { field: 'image_url', list: false }, strength: 'strength' });
  });

  it('image-to-video: Wan 2.2 (end frame ignored, frames and fps mapped)', () => {
    const { set, meta } = fixture('fal-ai_wan_v2.2-a14b_image-to-video');
    const a = analyzeSchemas(set, meta);
    expect(a.capabilities).toEqual(['animate']);
    expect(a.mapping).toMatchObject({ image: { field: 'image_url' }, numFrames: { field: 'num_frames', min: 17, max: 161 }, fps: { field: 'frames_per_second' }, output: { kind: 'video', media: 'video' } });
    const input = buildMappedInput(a.mapping!, { prompt: 'walk', imageUrls: ['https://x/a.png'], numFrames: 8, fps: 10, resolution: '480p' });
    expect(input).toMatchObject({ num_frames: 17, frames_per_second: 10, resolution: '480p', aspect_ratio: 'auto' });
    expect(input).not.toHaveProperty('end_image_url');
  });

  it('background removal: BiRefNet (no prompt)', () => {
    const { set, meta } = fixture('fal-ai_birefnet_v2');
    const a = analyzeSchemas(set, meta);
    expect(a.capabilities).toEqual(['removeBg']);
    expect(a.mapping!.output).toMatchObject({ kind: 'image', field: 'image' });
  });

  it('asks the user when an image-only model is not obviously a background remover', () => {
    const { set } = fixture('fal-ai_birefnet_v2');
    const a = analyzeSchemas(set, { endpoint: 'someone/upscaler', name: 'Upscaler', category: 'image-to-image' });
    expect(a.capabilities).toEqual([]);
    expect(a.choices).toEqual([expect.objectContaining({ key: 'capability', options: ['removeBg'] })]);
    const confirmed = analyzeSchemas(set, { endpoint: 'someone/upscaler' }, { capability: 'removeBg' });
    expect(confirmed.capabilities).toEqual(['removeBg']);
    expect(confirmed.choices).toEqual([]);
  });

  it('asks which image field to use when several are possible', () => {
    const set: SchemaSet = {
      root: {},
      input: { type: 'object', required: ['prompt', 'subject_image_url', 'style_image_url'], properties: { prompt: { type: 'string' }, subject_image_url: { type: 'string' }, style_image_url: { type: 'string' } } },
      output: { type: 'object', properties: { images: { type: 'array', items: { type: 'object', properties: { url: { type: 'string' } } } } } },
    };
    const a = analyzeSchemas(set, { endpoint: 'x/two-images' });
    expect(a.choices[0]).toMatchObject({ key: 'image', options: ['subject_image_url', 'style_image_url'] });
    // The other required image field cannot be filled: once chosen, the model is refused with a clear reason.
    const b = analyzeSchemas(set, { endpoint: 'x/two-images' }, { image: 'subject_image_url' });
    expect(b.incompatible).toContain('style_image_url');
  });

  it('refuses incompatible models with a reason', () => {
    const textToVideo: SchemaSet = { root: {}, input: { type: 'object', required: ['prompt'], properties: { prompt: { type: 'string' } } }, output: { type: 'object', properties: { video: { type: 'object', properties: { url: { type: 'string' } } } } } };
    expect(analyzeSchemas(textToVideo, { endpoint: 'x/t2v' }).incompatible).toContain('Text-to-video');
    const audio: SchemaSet = { root: {}, input: { type: 'object', properties: { text: { type: 'string' } } }, output: { type: 'object', properties: { audio: { type: 'object', properties: { url: { type: 'string' } } } } } };
    expect(analyzeSchemas(audio, { endpoint: 'x/tts' }).incompatible).toContain('neither an image nor a video');
    const needsMask: SchemaSet = { root: {}, input: { type: 'object', required: ['prompt', 'image_url', 'mask_url'], properties: { prompt: { type: 'string' }, image_url: { type: 'string' }, mask_url: { type: 'string' } } }, output: { type: 'object', properties: { images: { type: 'array', items: { type: 'object', properties: { url: { type: 'string' } } } } } } };
    expect(analyzeSchemas(needsMask, { endpoint: 'x/inpaint' }).incompatible).toContain('"mask_url"');
  });

  it('reads media URLs from outputs', () => {
    expect(mappedOutputUrls({ kind: 'images', field: 'images', media: 'image' }, { images: [{ url: 'https://a/1.png' }, { url: 'javascript:x' }] })).toEqual(['https://a/1.png']);
    expect(mappedOutputUrls({ kind: 'uris', field: '', media: 'image' }, ['https://a/1.png', 'https://a/2.png'])).toHaveLength(2);
    expect(mappedOutputUrls({ kind: 'video', field: 'video', media: 'video' }, { video: { url: 'https://a/v.mp4' } })).toEqual(['https://a/v.mp4']);
  });

  it('validates endpoint ids strictly', () => {
    for (const ok of ['fal-ai/flux-2/klein/9b/edit', 'wan/v2.6/image-to-video', 'bria/guided-remove-background', 'fal-ai/flux-pro/v1.1-ultra']) expect(isValidEndpointId(ok), ok).toBe(true);
    for (const bad of ['flux', 'https://evil.example/x', 'fal-ai/../admin', 'fal-ai//x', 'fal-ai/x?y=1', 'fal-ai/x#frag', 'a/b c', '@evil/x', 'fal-ai/x/']) expect(isValidEndpointId(bad), bad).toBe(false);
  });
});
