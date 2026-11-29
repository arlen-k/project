export const HF_OFFICIAL = 'https://huggingface.co/'
export const HF_MIRROR = 'https://hf-mirror.com/'

export function hfHost(useMirror: boolean): string {
  return useMirror ? HF_MIRROR : HF_OFFICIAL
}