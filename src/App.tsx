import React, { useEffect, useRef, useState } from 'react';
import {
  argbToCssHex,
  parseHexColor,
  RecolorPalette,
} from './lib/iconRecolorer';
import {
  ConversionStats,
  runThemeConversion,
} from './lib/themeArchiver';

export default function App() {
  const [mtzFile, setMtzFile] = useState<File | null>(null);
  const [hwtFile, setHwtFile] = useState<File | null>(null);
  const [themeName, setThemeName] = useState('');
  const [bgHex, setBgHex] = useState('#9ea7f5');
  const [fgHex, setFgHex] = useState('#ffffff');
  const [recolorIntensity, setRecolorIntensity] = useState(1);

  const [isProcessing, setIsProcessing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [statusMessage, setStatusMessage] = useState('');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [stats, setStats] = useState<ConversionStats | null>(null);
  const [previewUrls, setPreviewUrls] = useState<string[]>([]);
  const [readyBlob, setReadyBlob] = useState<Blob | null>(null);

  const mtzInputRef = useRef<HTMLInputElement>(null);
  const hwtInputRef = useRef<HTMLInputElement>(null);
  const previewUrlsRef = useRef<string[]>([]);

  useEffect(() => {
    previewUrlsRef.current = previewUrls;
  }, [previewUrls]);

  useEffect(() => {
    return () => {
      for (const url of previewUrlsRef.current) {
        URL.revokeObjectURL(url);
      }
    };
  }, []);

  const clearPreviews = () => {
    for (const url of previewUrlsRef.current) {
      URL.revokeObjectURL(url);
    }
    setPreviewUrls([]);
  };

  const bgArgb = parseHexColor(bgHex);
  const fgArgb = parseHexColor(fgHex);
  const canBuild = !isProcessing && hwtFile !== null;

  const handleMtzChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    if (file) {
      setMtzFile(file);
      setErrorMessage(null);
      setReadyBlob(null);
      setStats(null);
      clearPreviews();
    }
    e.target.value = '';
  };

  const handleHwtChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0] ?? null;
    if (file) {
      setHwtFile(file);
      setErrorMessage(null);
      setReadyBlob(null);
      setStats(null);
      clearPreviews();
    }
    e.target.value = '';
  };

  const handleClearMtz = () => {
    setMtzFile(null);
    setReadyBlob(null);
    setStats(null);
    clearPreviews();
  };

  const handleBuild = async () => {
    if (!hwtFile) {
      setErrorMessage('Выберите шаблон .hwt');
      return;
    }
    if (bgArgb === null) {
      setErrorMessage('Цвет фона: нужен HEX вида #9ea7f5');
      return;
    }
    if (fgArgb === null) {
      setErrorMessage('Цвет символа: нужен HEX вида #ffffff');
      return;
    }

    const name = themeName.trim() || 'RecoloredTheme';
    const palette: RecolorPalette = {
      bg: bgArgb,
      fg: fgArgb,
      intensity: recolorIntensity,
      flat: 0.35,
    };

    clearPreviews();
    setIsProcessing(true);
    setProgress(0);
    setStatusMessage('Старт…');
    setErrorMessage(null);
    setReadyBlob(null);
    setStats(null);

    try {
      const result = await runThemeConversion({
        mtzFile,
        hwtFile,
        themeName: name,
        palette,
        onProgress: (msg, p) => {
          setStatusMessage(msg);
          setProgress(Math.min(1, Math.max(0, p)));
        },
      });
      setStats(result.stats);
      setPreviewUrls(result.previewUrls);
      setReadyBlob(result.hwtBlob);
      setIsProcessing(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setErrorMessage(`Ошибка: ${msg}`);
      setIsProcessing(false);
    }
  };

  const handleSaveHwt = () => {
    if (!readyBlob) return;
    const suggestedName = `${themeName.trim() || 'RecoloredTheme'}.hwt`;
    const url = URL.createObjectURL(readyBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = suggestedName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    setStatusMessage('Файл сохранён!');
  };

  return (
    <div className="min-h-screen bg-[#fdfbff] text-[#1b1b1f] flex flex-col">
      <header className="sticky top-0 z-10 bg-[#dbe1ff] text-[#00174b] shadow-xs">
        <div className="max-w-lg mx-auto px-4 h-14 flex items-center justify-between">
          <h1 className="text-xl font-bold tracking-tight">MtzToHwt</h1>
        </div>
      </header>

      <main className="w-full max-w-lg mx-auto px-4 py-4 flex flex-col gap-3">
        {/* 1. Файлы */}
        <SectionCard title="1. Файлы">
          <input
            ref={mtzInputRef}
            type="file"
            accept=".mtz,.zip"
            className="hidden"
            onChange={handleMtzChange}
          />
          <input
            ref={hwtInputRef}
            type="file"
            accept=".hwt,.zip"
            className="hidden"
            onChange={handleHwtChange}
          />

          <FilePickerRow
            label="Донорская тема (.mtz), необязательно"
            fileName={mtzFile ? mtzFile.name : 'Не выбрано'}
            hasFile={mtzFile !== null}
            onPick={() => mtzInputRef.current?.click()}
          />
          {mtzFile && (
            <button
              type="button"
              onClick={handleClearMtz}
              className="mt-1.5 text-xs font-medium text-[#4459a9] hover:underline cursor-pointer"
            >
              Убрать .mtz
            </button>
          )}

          <div className="h-2.5" />

          <FilePickerRow
            label="Шаблон темы (.hwt)"
            fileName={hwtFile ? hwtFile.name : 'Не выбрано'}
            hasFile={hwtFile !== null}
            onPick={() => hwtInputRef.current?.click()}
          />
        </SectionCard>

        {/* 2. Цвета */}
        <SectionCard title="2. Цвета">
          <div className="grid grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="bg-hex-input"
                className="block text-xs font-medium text-[#44464f] mb-1"
              >
                Фон
              </label>
              <input
                id="bg-hex-input"
                type="text"
                value={bgHex}
                onChange={(e) => setBgHex(e.target.value)}
                placeholder="#9ea7f5"
                className={`w-full rounded-lg border px-3 py-2 text-sm bg-white outline-none transition-colors ${
                  bgArgb === null
                    ? 'border-[#ba1a1a] focus:ring-2 focus:ring-[#ba1a1a]/30'
                    : 'border-[#757780] focus:border-[#4459a9] focus:ring-2 focus:ring-[#4459a9]/25'
                }`}
              />
            </div>

            <div>
              <label
                htmlFor="fg-hex-input"
                className="block text-xs font-medium text-[#44464f] mb-1"
              >
                Символ
              </label>
              <input
                id="fg-hex-input"
                type="text"
                value={fgHex}
                onChange={(e) => setFgHex(e.target.value)}
                placeholder="#ffffff"
                className={`w-full rounded-lg border px-3 py-2 text-sm bg-white outline-none transition-colors ${
                  fgArgb === null
                    ? 'border-[#ba1a1a] focus:ring-2 focus:ring-[#ba1a1a]/30'
                    : 'border-[#757780] focus:border-[#4459a9] focus:ring-2 focus:ring-[#4459a9]/25'
                }`}
              />
            </div>
          </div>

          <div className="flex items-center gap-2.5 mt-3">
            <label
              className="relative w-10 h-10 rounded-[10px] border border-black/10 overflow-hidden cursor-pointer shadow-xs"
              style={{ backgroundColor: argbToCssHex(bgArgb) }}
              title="Выбрать цвет фона"
            >
              <input
                type="color"
                value={argbToCssHex(bgArgb)}
                onChange={(e) => setBgHex(e.target.value)}
                className="opacity-0 absolute inset-0 w-full h-full cursor-pointer"
              />
            </label>
            <label
              className="relative w-10 h-10 rounded-[10px] border border-black/10 overflow-hidden cursor-pointer shadow-xs"
              style={{ backgroundColor: argbToCssHex(fgArgb) }}
              title="Выбрать цвет символа"
            >
              <input
                type="color"
                value={argbToCssHex(fgArgb)}
                onChange={(e) => setFgHex(e.target.value)}
                className="opacity-0 absolute inset-0 w-full h-full cursor-pointer"
              />
            </label>
          </div>
        </SectionCard>

        {/* 3. Настройки */}
        <SectionCard title="3. Настройки">
          <div>
            <label
              htmlFor="theme-name-input"
              className="block text-xs font-medium text-[#44464f] mb-1"
            >
              Название итоговой темы
            </label>
            <input
              id="theme-name-input"
              type="text"
              value={themeName}
              onChange={(e) => setThemeName(e.target.value)}
              placeholder="RecoloredTheme"
              className="w-full rounded-lg border border-[#757780] bg-white px-3 py-2 text-sm outline-none focus:border-[#4459a9] focus:ring-2 focus:ring-[#4459a9]/25"
            />
          </div>

          <div className="mt-3 flex items-center justify-between gap-3 opacity-60">
            <div>
              <div className="text-sm font-medium text-[#1b1b1f]">
                Все приложения на телефоне
              </div>
              <div className="text-xs text-[#44464f]">
                Доступно только в Android APK (браузер не имеет доступа к списку установленных приложений)
              </div>
            </div>
            <input
              type="checkbox"
              checked={false}
              disabled
              aria-label="Все приложения на телефоне"
              className="w-5 h-5 accent-[#4459a9]"
            />
          </div>

          <div className="mt-3">
            <div className="text-sm text-[#1b1b1f] mb-1">
              Интенсивность перекраски: {Math.round(recolorIntensity * 100)}%
            </div>
            <input
              type="range"
              min={0}
              max={1}
              step={0.05}
              value={recolorIntensity}
              onChange={(e) => setRecolorIntensity(parseFloat(e.target.value))}
              className="w-full accent-[#4459a9] cursor-pointer"
            />
          </div>
        </SectionCard>

        {/* Кнопка сборки */}
        <button
          type="button"
          onClick={handleBuild}
          disabled={!canBuild}
          className="w-full rounded-full py-2.5 px-5 text-base font-medium text-white bg-[#4459a9] hover:bg-[#384b96] disabled:bg-[#1b1b1f]/12 disabled:text-[#1b1b1f]/38 transition-colors cursor-pointer disabled:cursor-not-allowed"
        >
          Собрать .hwt
        </button>

        {/* Прогресс / статус */}
        {(isProcessing || statusMessage) && (
          <SectionCard>
            {isProcessing && (
              <div className="w-full h-1.5 bg-[#e1e2ec] rounded-full overflow-hidden mb-2">
                <div
                  className="h-full bg-[#4459a9] transition-all duration-150"
                  style={{ width: `${Math.round(progress * 100)}%` }}
                />
              </div>
            )}
            <p className="text-xs text-[#44464f]">{statusMessage}</p>
          </SectionCard>
        )}

        {/* Ошибка */}
        {errorMessage && (
          <div className="w-full rounded-xl bg-[#ffdad6] text-[#410002] p-3 text-xs">
            {errorMessage}
          </div>
        )}

        {/* Статистика */}
        {stats && (
          <SectionCard title="Статистика">
            <StatsRow label="Заменено иконками из .mtz" value={stats.replaced} />
            <StatsRow label="Добавлено из .mtz" value={stats.addedFromDonor} />
            <StatsRow label="Перекрашено из шаблона" value={stats.recolored} />
          </SectionCard>
        )}

        {/* Предпросмотр */}
        {previewUrls.length > 0 && (
          <SectionCard title="Предпросмотр иконок">
            <div className="grid grid-cols-5 gap-2">
              {previewUrls.map((url, idx) => (
                <img
                  key={`${url}-${idx}`}
                  src={url}
                  alt={`Иконка ${idx + 1}`}
                  className="w-full aspect-square rounded-xl object-contain"
                />
              ))}
            </div>
          </SectionCard>
        )}

        {/* Сохранение */}
        {readyBlob && (
          <button
            type="button"
            onClick={handleSaveHwt}
            className="w-full rounded-full py-2.5 px-5 text-base font-medium text-white bg-[#575e71] hover:bg-[#464c5d] transition-colors cursor-pointer"
          >
            Сохранить .hwt
          </button>
        )}

        <div className="h-6" />
      </main>
    </div>
  );
}

function SectionCard({
  title,
  children,
}: {
  title?: string;
  children: React.ReactNode;
}) {
  return (
    <section className="w-full rounded-xl bg-[#e1e2ec]/75 p-4">
      {title && (
        <h2 className="text-xs font-semibold text-[#4459a9] mb-2.5">{title}</h2>
      )}
      {children}
    </section>
  );
}

function FilePickerRow({
  label,
  fileName,
  hasFile,
  onPick,
}: {
  label: string;
  fileName: string;
  hasFile: boolean;
  onPick: () => void;
}) {
  return (
    <div className="flex items-center gap-2.5">
      <button
        type="button"
        onClick={onPick}
        className="w-40 shrink-0 rounded-full bg-[#dbe1ff] hover:bg-[#cdd5fb] text-[#00174b] px-3 py-2 text-xs font-medium leading-tight text-center transition-colors cursor-pointer"
      >
        {label}
      </button>
      <span
        className={`text-xs truncate ${
          hasFile ? 'text-[#1b1b1f] font-medium' : 'text-[#44464f]'
        }`}
        title={fileName}
      >
        {fileName}
      </span>
    </div>
  );
}

function StatsRow({ label, value }: { label: string; value: number }) {
  return (
    <div className="flex items-center justify-between py-0.5 text-sm">
      <span className="text-[#1b1b1f]">{label}</span>
      <span className="font-bold text-[#4459a9]">{value}</span>
    </div>
  );
}
