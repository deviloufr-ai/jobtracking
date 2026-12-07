// Shared CV -> PDF Blob. Delivery (download / share sheet) stays with the caller via deliverFile.
// `html2canvas` extras are merged over the defaults (CVGenerator passes imageTimeout/letterRendering).
export async function cvPdfBlob(html, filename, html2canvas = {}) {
  const { default: html2pdf } = await import('html2pdf.js')
  const element = document.createElement('div')
  element.innerHTML = html
  Object.assign(element.style, {
    padding: '0',
    margin: '0',
    fontFamily: 'Arial, Helvetica, sans-serif',
    lineHeight: '1.2',
    color: '#000',
    backgroundColor: '#fff',
    width: '210mm',
    boxSizing: 'border-box',
    wordWrap: 'break-word',
    overflowWrap: 'break-word',
  })

  // margin [top,left,bottom,right] mm: horizontal margins come from the template.
  // Leave `element` detached: positioning it makes html2canvas render a blank page.
  const opt = {
    margin: [12, 0, 14, 0],
    filename: `${filename}.pdf`,
    image: { type: 'jpeg', quality: 0.92 },
    html2canvas: { scale: 2, useCORS: true, allowTaint: true, backgroundColor: '#ffffff', logging: false, ...html2canvas },
    jsPDF: { unit: 'mm', format: 'a4', orientation: 'portrait', compress: true, hotfixes: ['px_scaling'] },
    pagebreak: { mode: ['css', 'legacy'], avoid: '.cv-block' },
  }
  return html2pdf().set(opt).from(element).outputPdf('blob')
}

export function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(r.result)
    r.onerror = () => reject(r.error)
    r.readAsDataURL(blob)
  })
}
