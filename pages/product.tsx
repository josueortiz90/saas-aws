"use client";

import { useEffect, useMemo, useRef, useState, FormEvent } from "react";
import { useAuth } from "@clerk/nextjs";
import DatePicker from "react-datepicker";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import remarkBreaks from "remark-breaks";
import { fetchEventSource } from "@microsoft/fetch-event-source";
import { Protect, PricingTable, UserButton } from "@clerk/nextjs";

type ConsultationHistoryItem = {
  id: string;
  createdAt: string; // ISO
  patientName: string;
  visitDate: string; // YYYY-MM-DD
  notes: string;
  output: string;
};

const STORAGE_KEY = "medinotes_history_v1";

function formatDate(isoOrYmd: string) {
  try {
    const d = isoOrYmd.includes("T") ? new Date(isoOrYmd) : new Date(isoOrYmd + "T00:00:00");
    return d.toLocaleDateString();
  } catch {
    return isoOrYmd;
  }
}

function safeFilePart(value: string) {
  return (value || "")
    .replace(/[^\w\s-]/g, "")
    .trim()
    .replace(/\s+/g, "-")
    .slice(0, 60);
}

function downloadTextFile(filename: string, content: string) {
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}

// Markdown simple -> texto plano legible para PDF
function mdToPlainText(md: string) {
  if (!md) return "";
  return md
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/```/g, ""))
    .replace(/`([^`]+)`/g, "$1")
    .replace(/^#{1,6}\s+/gm, "")
    .replace(/\*\*([^*]+)\*\*/g, "$1")
    .replace(/\*([^*]+)\*/g, "$1")
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, "$1 ($2)")
    .replace(/^\s*[-*+]\s+/gm, "• ")
    .replace(/^\s*\d+\.\s+/gm, "• ")
    .replace(/^\s*>\s?/gm, "")
    .replace(/\r/g, "")
    .trim();
}

// Tipos mínimos para evitar `any`
type JsPDFCtor = new (options: { unit: "mm"; format: "a4"; orientation: "p" }) => JsPDFDoc;
type JsPDFDoc = {
  internal: { pageSize: { getWidth(): number; getHeight(): number } };
  addPage(): void;
  setPage(pageNumber: number): void;
  getNumberOfPages(): number;
  setFillColor(r: number, g: number, b: number): void;
  rect(x: number, y: number, w: number, h: number, style?: "F" | "S" | "DF"): void;
  setTextColor(r: number, g: number, b: number): void;
  setFont(fontName: string, fontStyle: "normal" | "bold" | "italic"): void;
  setFontSize(size: number): void;
  text(
    text: string,
    x: number,
    y: number,
    options?: { align?: "left" | "right" | "center" }
  ): void;
  setDrawColor(r: number, g: number, b: number): void;
  line(x1: number, y1: number, x2: number, y2: number): void;
  splitTextToSize(text: string, maxWidth: number): string[];
  save(filename: string): void;
};

// autoTable: solo lo que usamos
type AutoTableFn = (
  doc: JsPDFDoc,
  options: {
    startY: number;
    theme: "grid";
    head: string[][];
    body: string[][];
    styles: { font: string; fontSize: number; cellPadding: number };
    headStyles: { fillColor: [number, number, number]; textColor: [number, number, number]; fontStyle: "bold" };
    margin: { left: number; right: number };
  }
) => void;

// doc.lastAutoTable.finalY (lo usamos sin @ts-ignore)
type JsPDFWithLastTable = JsPDFDoc & { lastAutoTable?: { finalY: number } };

function ConsultationForm() {
  const { getToken } = useAuth();

  // Form state
  const [patientName, setPatientName] = useState("");
  const [visitDate, setVisitDate] = useState<Date | null>(new Date());
  const [notes, setNotes] = useState("");

  // Streaming state
  const [output, setOutput] = useState("");
  const [loading, setLoading] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // History
  const [history, setHistory] = useState<ConsultationHistoryItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  // Abort controller reference (to cancel streaming)
  const abortRef = useRef<AbortController | null>(null);

  // Load history
  useEffect(() => {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      if (raw) setHistory(JSON.parse(raw) as ConsultationHistoryItem[]);
    } catch {
      // ignore
    }
  }, []);

  // Persist history
  useEffect(() => {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(history));
    } catch {
      // ignore
    }
  }, [history]);

  const selectedItem = useMemo(() => {
    if (!selectedId) return null;
    return history.find((h) => h.id === selectedId) ?? null;
  }, [history, selectedId]);

  function resetForm() {
    setPatientName("");
    setVisitDate(new Date());
    setNotes("");
    setOutput("");
    setErrorMsg(null);
    setSelectedId(null);
  }

  function loadFromHistory(item: ConsultationHistoryItem) {
    setSelectedId(item.id);
    setPatientName(item.patientName);
    setVisitDate(new Date(item.visitDate + "T00:00:00"));
    setNotes(item.notes);
    setOutput(item.output);
    setErrorMsg(null);
  }

  function deleteHistoryItem(id: string) {
    setHistory((prev) => prev.filter((x) => x.id !== id));
    if (selectedId === id) setSelectedId(null);
  }

  async function copyOutput() {
    try {
      await navigator.clipboard.writeText(output);
    } catch {
      setErrorMsg("No se pudo copiar al portapapeles (permiso del navegador).");
    }
  }

  function exportMarkdown() {
    const ymd = visitDate?.toISOString().slice(0, 10) ?? "sin-fecha";
    const safeName = safeFilePart(patientName || "paciente") || "paciente";
    const filename = `consulta-${safeName}-${ymd}.md`;

    const md = `# Resumen de consulta

**Paciente:** ${patientName || "(sin nombre)"}  
**Fecha:** ${ymd}

---

## Notas
${notes}

---

## Resultado
${output}
`;

    downloadTextFile(filename, md);
  }

  function stopGeneration() {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
    setLoading(false);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();

    setErrorMsg(null);
    setOutput("");
    setLoading(true);

    const jwt = await getToken();
    if (!jwt) {
      setErrorMsg("Autenticación requerida (token no disponible).");
      setLoading(false);
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;

    let buffer = "";

    try {
      await fetchEventSource("/api/consultation", {
        signal: controller.signal,
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${jwt}`,
        },
        body: JSON.stringify({
          patient_name: patientName,
          date_of_visit: visitDate?.toISOString().slice(0, 10),
          notes,
        }),
        onmessage(ev) {
          buffer += ev.data;
          setOutput(buffer);
        },
        onclose() {
          setLoading(false);
          abortRef.current = null;

          if (buffer.trim().length > 0) {
            const item: ConsultationHistoryItem = {
              id: crypto.randomUUID(),
              createdAt: new Date().toISOString(),
              patientName,
              visitDate: visitDate?.toISOString().slice(0, 10) ?? "",
              notes,
              output: buffer,
            };

            setHistory((prev) => [item, ...prev].slice(0, 30));
            setSelectedId(item.id);
          }
        },
        onerror(err) {
          console.error("SSE error:", err);
          setErrorMsg("Ocurrió un error al generar el resumen. Intenta nuevamente.");
          controller.abort();
          abortRef.current = null;
          setLoading(false);
        },
      });
    } catch (err) {
      console.error("Submit error:", err);
      setErrorMsg("No se pudo conectar con el servidor.");
      setLoading(false);
      abortRef.current = null;
    }
  }

  // ✅ PDF Pro (layout), sin any / sin ts-ignore
  async function exportPDFPro() {
    if (!output?.trim()) {
      setErrorMsg("No hay resultado para exportar. Genera un resumen primero.");
      return;
    }
    setErrorMsg(null);

    // Import dinámico (evita SSR/build issues)
    const jsPDFModule = (await import("jspdf")) as unknown as { default: JsPDFCtor };
    const autoTableModule = (await import("jspdf-autotable")) as unknown as { default: AutoTableFn } | AutoTableFn;

    const JsPDF = jsPDFModule.default;
    const autoTable: AutoTableFn =
      typeof autoTableModule === "function" ? autoTableModule : autoTableModule.default;

    const docBase = new JsPDF({ unit: "mm", format: "a4", orientation: "p" });
    const doc = docBase as JsPDFWithLastTable;

    const pageWidth = doc.internal.pageSize.getWidth();
    const pageHeight = doc.internal.pageSize.getHeight();

    const marginX = 14;
    const marginTop = 14;
    const marginBottom = 14;

    const ymdVisit = visitDate?.toISOString().slice(0, 10) ?? "sin-fecha";
    const generatedAt = new Date();

    const ensureSpace = (currentY: number, needed: number) => {
      if (currentY + needed <= pageHeight - marginBottom) return currentY;
      doc.addPage();
      return marginTop;
    };

    const addHeader = () => {
      doc.setFillColor(33, 99, 235);
      doc.rect(0, 0, pageWidth, 18,  "F");

      doc.setTextColor(255, 255, 255);
      doc.setFont("helvetica", "bold");
      doc.setFontSize(14);
      doc.text("MediNotes Pro", marginX, 11);

      doc.setFont("helvetica", "normal");
      doc.setFontSize(10);
      doc.text("Reporte de consulta médica (generado por IA)", pageWidth - marginX, 11, { align: "right" });

      doc.setTextColor(20, 20, 20);
    };

    const addFooterAllPages = () => {
      const total = doc.getNumberOfPages();
      for (let i = 1; i <= total; i++) {
        doc.setPage(i);
        doc.setFont("helvetica", "normal");
        doc.setFontSize(9);
        doc.setTextColor(110, 110, 110);
        doc.text(`Página ${i} de ${total}`, pageWidth - marginX, pageHeight - 8, { align: "right" });
        doc.text("Confidencial — Uso clínico interno", marginX, pageHeight - 8);
        doc.setTextColor(20, 20, 20);
      }
    };

    const addSectionTitle = (title: string, y: number) => {
      doc.setDrawColor(220, 220, 220);
      doc.line(marginX, y, pageWidth - marginX, y);
      y += 6;

      doc.setFont("helvetica", "bold");
      doc.setFontSize(12);
      doc.setTextColor(33, 33, 33);
      doc.text(title, marginX, y);

      doc.setFont("helvetica", "normal");
      doc.setFontSize(10);
      doc.setTextColor(20, 20, 20);
      return y + 4;
    };

    const addWrappedText = (text: string, y: number) => {
      const maxWidth = pageWidth - marginX * 2;
      const lines = doc.splitTextToSize(text, maxWidth);

      doc.setFont("helvetica", "normal");
      doc.setFontSize(10);
      doc.setTextColor(20, 20, 20);

      for (const line of lines) {
        y = ensureSpace(y, 6);
        doc.text(line, marginX, y);
        y += 5;
      }
      return y;
    };

    addHeader();

    let y = 26;

    doc.setFont("helvetica", "bold");
    doc.setFontSize(16);
    doc.setTextColor(20, 20, 20);
    doc.text("Resumen de Consulta", marginX, y);
    y += 6;

    doc.setFont("helvetica", "normal");
    doc.setFontSize(10);
    doc.setTextColor(90, 90, 90);
    doc.text(`Fecha de visita: ${ymdVisit}`, marginX, y);
    doc.text(`Generado: ${generatedAt.toLocaleString()}`, pageWidth - marginX, y, { align: "right" });
    doc.setTextColor(20, 20, 20);
    y += 6;

    y = ensureSpace(y, 25);

    autoTable(doc, {
      startY: y,
      theme: "grid",
      head: [["Paciente", "Fecha de visita", "Fecha de generación"]],
      body: [[patientName || "(sin nombre)", ymdVisit, generatedAt.toLocaleString()]],
      styles: { font: "helvetica", fontSize: 10, cellPadding: 3 },
      headStyles: { fillColor: [241, 245, 249], textColor: [20, 20, 20], fontStyle: "bold" },
      margin: { left: marginX, right: marginX },
    });

    const afterTableY = doc.lastAutoTable?.finalY;
    y = (afterTableY ?? y) + 10;

    y = ensureSpace(y, 12);
    y = addSectionTitle("Notas de la consulta", y);
    y = addWrappedText((notes || "").trim() || "(sin notas)", y + 2);

    y = ensureSpace(y, 12);
    y = addSectionTitle("Resultado generado por IA", y);
    y = addWrappedText(mdToPlainText(output) || "(sin contenido)", y + 2);

    y = ensureSpace(y, 14);
    doc.setFont("helvetica", "italic");
    doc.setFontSize(9);
    doc.setTextColor(110, 110, 110);

    const disclaimer =
      "Nota: Este documento es un apoyo de redacción clínica. Verifique y valide la información antes de compartirla con el paciente o incorporarla a la historia clínica.";
    const discLines = doc.splitTextToSize(disclaimer, pageWidth - marginX * 2);

    for (const line of discLines) {
      y = ensureSpace(y, 6);
      doc.text(line, marginX, y);
      y += 4.5;
    }

    doc.setTextColor(20, 20, 20);

    addFooterAllPages();

    const safeName = safeFilePart(patientName || "paciente") || "paciente";
    doc.save(`consulta-${safeName}-${ymdVisit}.pdf`);
  }

  return (
    <div className="container mx-auto px-4 py-12 max-w-6xl">
      <div className="flex flex-col md:flex-row gap-8">
        {/* LEFT: History */}
        <aside className="md:w-1/3 bg-white dark:bg-gray-800 rounded-xl shadow-lg p-6 h-fit">
          <div className="flex items-center justify-between mb-4">
            <h2 className="text-lg font-semibold text-gray-900 dark:text-gray-100">Historial</h2>
            <button
              type="button"
              onClick={resetForm}
              className="text-sm px-3 py-1.5 rounded-lg border border-gray-300 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700 text-gray-700 dark:text-gray-200"
            >
              Nueva
            </button>
          </div>

          {history.length === 0 ? (
            <p className="text-sm text-gray-600 dark:text-gray-400">
              Aún no hay consultas guardadas. Genera un resumen para que aparezca aquí.
            </p>
          ) : (
            <div className="space-y-3">
              {history.map((h) => (
                <div
                  key={h.id}
                  className={`p-3 rounded-lg border cursor-pointer transition ${
                    selectedId === h.id
                      ? "border-blue-500 bg-blue-50 dark:bg-gray-700"
                      : "border-gray-200 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700"
                  }`}
                  onClick={() => loadFromHistory(h)}
                >
                  <div className="flex items-start justify-between gap-2">
                    <div>
                      <div className="text-sm font-semibold text-gray-900 dark:text-gray-100">
                        {h.patientName || "(sin nombre)"}
                      </div>
                      <div className="text-xs text-gray-600 dark:text-gray-400">
                        Visita: {formatDate(h.visitDate)} · Guardado: {formatDate(h.createdAt)}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        deleteHistoryItem(h.id);
                      }}
                      className="text-xs px-2 py-1 rounded-md border border-gray-300 dark:border-gray-700 hover:bg-gray-100 dark:hover:bg-gray-600"
                      title="Eliminar"
                    >
                      🗑️
                    </button>
                  </div>
                </div>
              ))}
            </div>
          )}

          <div className="mt-6 text-xs text-gray-500 dark:text-gray-400">
            *El historial se guarda en este navegador (localStorage).
          </div>
        </aside>

        {/* RIGHT: Form + Output */}
        <section className="md:w-2/3">
          <h1 className="text-4xl font-bold text-gray-900 dark:text-gray-100 mb-6">
            Notas de Consultas
          </h1>

          <form onSubmit={handleSubmit} className="space-y-6 bg-white dark:bg-gray-800 rounded-xl shadow-lg p-8">
            {errorMsg && (
              <div className="p-4 rounded-lg bg-red-50 dark:bg-red-900/30 border border-red-200 dark:border-red-900 text-red-700 dark:text-red-200">
                {errorMsg}
              </div>
            )}

            <div className="space-y-2">
              <label htmlFor="patient" className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                Nombre del Paciente
              </label>
              <input
                id="patient"
                type="text"
                required
                value={patientName}
                onChange={(e) => setPatientName(e.target.value)}
                className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent dark:bg-gray-700 dark:text-white"
                placeholder="Ingrese el nombre completo del paciente"
              />
            </div>

            <div className="space-y-2">
              <label htmlFor="date" className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                Fecha de la Visita
              </label>
              <DatePicker
                id="date"
                selected={visitDate}
                onChange={(d: Date | null) => setVisitDate(d)}
                dateFormat="yyyy-MM-dd"
                placeholderText="Seleccione la fecha"
                required
                className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent dark:bg-gray-700 dark:text-white"
              />
            </div>

            <div className="space-y-2">
              <label htmlFor="notes" className="block text-sm font-medium text-gray-700 dark:text-gray-300">
                Notas de la Consulta
              </label>
              <textarea
                id="notes"
                required
                rows={8}
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                className="w-full px-4 py-2 border border-gray-300 dark:border-gray-600 rounded-lg focus:ring-2 focus:ring-blue-500 focus:border-transparent dark:bg-gray-700 dark:text-white"
                placeholder="Ingrese las notas detalladas de la consulta..."
              />
            </div>

            <div className="flex flex-col sm:flex-row gap-3">
              <button
                type="submit"
                disabled={loading}
                className="flex-1 bg-blue-600 hover:bg-blue-700 disabled:bg-blue-400 text-white font-semibold py-3 px-6 rounded-lg transition-colors duration-200"
              >
                {loading ? "Generando Resumen..." : "Generar Resumen"}
              </button>

              <button
                type="button"
                onClick={stopGeneration}
                disabled={!loading}
                className="sm:w-48 border border-gray-300 dark:border-gray-700 hover:bg-gray-50 dark:hover:bg-gray-700 disabled:opacity-50 text-gray-800 dark:text-gray-200 font-semibold py-3 px-6 rounded-lg transition-colors duration-200"
              >
                Cancelar
              </button>
            </div>
          </form>

          {output && (
            <section className="mt-8 bg-gray-50 dark:bg-gray-800 rounded-xl shadow-lg p-8">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 mb-6">
                <div>
                  <h3 className="text-xl font-semibold text-gray-900 dark:text-gray-100">Resultado</h3>
                  {selectedItem && (
                    <div className="text-sm text-gray-600 dark:text-gray-400">
                      Cargado desde historial · {formatDate(selectedItem.createdAt)}
                    </div>
                  )}
                </div>

                <div className="flex gap-2 flex-wrap">
                  <button
                    type="button"
                    onClick={copyOutput}
                    className="px-4 py-2 rounded-lg bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-600 text-sm"
                  >
                    📋 Copiar
                  </button>

                  <button
                    type="button"
                    onClick={exportMarkdown}
                    className="px-4 py-2 rounded-lg bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-600 text-sm"
                  >
                    ⬇️ Descargar .md
                  </button>

                  <button
                    type="button"
                    onClick={exportPDFPro}
                    className="px-4 py-2 rounded-lg bg-white dark:bg-gray-700 border border-gray-300 dark:border-gray-600 hover:bg-gray-100 dark:hover:bg-gray-600 text-sm"
                  >
                    🧾 Exportar PDF (Pro)
                  </button>
                </div>
              </div>

              <div className="markdown-content prose prose-blue dark:prose-invert max-w-none">
                <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]}>{output}</ReactMarkdown>
              </div>
            </section>
          )}
        </section>
      </div>
    </div>
  );
}

export default function Product() {
  return (
    <main className="min-h-screen bg-gradient-to-br from-gray-50 to-gray-100 dark:from-gray-900 dark:to-gray-800">
      <div className="absolute top-4 right-4">
        <UserButton showName={true} />
      </div>

      <Protect
        plan="premium_subscription"
        fallback={
          <div className="container mx-auto px-4 py-12">
            <header className="text-center mb-12">
              <h1 className="text-5xl font-bold bg-gradient-to-r from-blue-600 to-indigo-600 bg-clip-text text-transparent mb-4">
                Plan Profesional de Salud
              </h1>
              <p className="text-gray-600 dark:text-gray-400 text-lg mb-8">
                Simplifica tus consultas con los resúmenes de IA
              </p>
            </header>
            <div className="max-w-4xl mx-auto">
              <PricingTable />
            </div>
          </div>
        }
      >
        <ConsultationForm />
      </Protect>
    </main>
  );
}