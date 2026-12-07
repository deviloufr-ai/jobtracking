import { describe, it, expect, vi } from 'vitest'

const blob = new Blob(['pdf'], { type: 'application/pdf' })
const set = vi.fn()
vi.mock('html2pdf.js', () => {
  const chain = { set: (o) => { set(o); return chain }, from: () => chain, outputPdf: () => Promise.resolve(blob) }
  return { default: () => chain }
})

import { cvPdfBlob, blobToDataUrl } from './cvPdf'

describe('cvPdf', () => {
  it('returns the html2pdf blob with A4 options', async () => {
    expect(await cvPdfBlob('<p>x</p>', 'cv')).toBe(blob)
    expect(set.mock.calls[0][0].jsPDF.format).toBe('a4')
  })
  it('merges html2canvas extras', async () => {
    await cvPdfBlob('<p>x</p>', 'cv', { letterRendering: true })
    expect(set.mock.calls[1][0].html2canvas).toMatchObject({ scale: 2, letterRendering: true })
  })
  it('blobToDataUrl yields a pdf data url', async () => {
    expect(await blobToDataUrl(new Blob(['a'], { type: 'application/pdf' }))).toMatch(/^data:application\/pdf;base64,/)
  })
})
