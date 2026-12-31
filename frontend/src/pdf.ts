// abcjs produces one SVG per staff system. Keep each system on a single page.
export async function downloadPDF(container: HTMLElement, title: string) {
  const { jsPDF } = await import("jspdf");
  const doc = new jsPDF({ unit: "pt", format: "letter", compress: true });
  const margin = 36,
    width = doc.internal.pageSize.getWidth() - 2 * margin;
  const systems = Array.from(container.querySelectorAll("svg"));
  if (!systems.length) throw Error("Missing score");
  let y = margin;
  for (const original of systems) {
    const svg = original.cloneNode(true) as SVGSVGElement;
    const view = svg.viewBox.baseVal;
    const w = view.width || svg.width.baseVal.value,
      h = view.height || svg.height.baseVal.value;
    if (!h || !w) continue;
    svg.removeAttribute("style");
    svg.setAttribute("width", String(w));
    svg.setAttribute("height", String(h));
    const height = (width * h) / w;
    if (y + height > doc.internal.pageSize.getHeight() - margin) {
      doc.addPage();
      y = margin;
    }
    const uri = URL.createObjectURL(
      new Blob([new XMLSerializer().serializeToString(svg)], {
        type: "image/svg+xml;charset=utf-8",
      }),
    );
    try {
      const img = new Image();
      img.src = uri;
      await img.decode();
      const canvas = document.createElement("canvas");
      canvas.width = 2160;
      canvas.height = Math.ceil(height * 4);
      const ctx = canvas.getContext("2d")!;
      ctx.fillStyle = "white";
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      doc.addImage(
        canvas.toDataURL("image/png"),
        "PNG",
        margin,
        y,
        width,
        height,
      );
      y += height;
    } finally {
      URL.revokeObjectURL(uri);
    }
  }
  doc.setProperties({ title });
  doc.save("lead-sheet.pdf");
}
