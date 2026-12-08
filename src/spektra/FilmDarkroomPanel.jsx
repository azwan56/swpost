/* SPDX-License-Identifier: GPL-3.0-or-later */
import React, { useEffect, useMemo, useState } from 'react';
import {
  CURATED_FILM_IDS,
  compatiblePaperOptions,
  defaultPaperForFilm,
  findFilm,
  loadSpektraCatalog
} from './catalog.js';
import { SPEKTRA_UI_DEFAULTS } from './defaults.js';
import { initSpektraEngine, subscribeEngineStatus } from './spektraClient.js';
import { IconFilm, IconRotateCcw } from '../components/Icons.jsx';

export function FilmDarkroomPanel({
  params,
  onUpdateParams,
  activeImage,
  selectedBatchCount,
  isRenderingPreview,
  isBatchProcessing,
  onBatchDevelop,
  onRestoreOriginal
}) {
  const [catalog, setCatalog] = useState(null);
  const [engineStatus, setEngineStatus] = useState('idle');

  useEffect(() => {
    const unsub = subscribeEngineStatus(setEngineStatus);
    loadSpektraCatalog(import.meta.env.BASE_URL || '/')
      .then(setCatalog)
      .catch((err) => console.warn('[SpektraPanel] catalog load error:', err));
    initSpektraEngine().catch(() => {});
    return unsub;
  }, []);

  const currentFilm = useMemo(() => findFilm(catalog, params.film), [catalog, params.film]);
  const paperOptions = useMemo(
    () => (catalog ? compatiblePaperOptions(catalog, params.film) : []),
    [catalog, params.film]
  );

  const visibleFilms = useMemo(() => {
    const allFilms = catalog?.films || [];
    const byId = new Map(allFilms.map((f) => [f.id, f]));
    return CURATED_FILM_IDS.map((id) => byId.get(id)).filter(Boolean);
  }, [catalog]);

  const handleSelectFilm = (filmId) => {
    const nextPaper = catalog ? defaultPaperForFilm(catalog, filmId, params.paper) : params.paper;
    onUpdateParams({ film: filmId, paper: nextPaper, border: false, dateOn: false });
  };

  const engineBadge = (() => {
    if (engineStatus === 'wasm') return { text: 'SpektraLab WASM', cls: 'ready' };
    if (engineStatus === 'js-spectral') return { text: '81波段光谱引擎', cls: 'ready' };
    if (engineStatus === 'loading') return { text: '正在加载光谱引擎…', cls: 'loading' };
    if (engineStatus === 'error') return { text: '备用光谱模式', cls: 'warn' };
    return { text: 'SpektraLab 暗房', cls: 'loading' };
  })();

  return (
    <div className="h5-panel-card spk-panel">
      <div className="h5-panel-header">
        <div>
          <div className="spk-title-row">
            <h2 className="h5-panel-title">
              <IconFilm size={17} />
              <span>物理胶片暗房</span>
            </h2>
            <span className={`spk-engine-pill ${engineBadge.cls}`}>{engineBadge.text}</span>
            {activeImage?.isRaw && (
              <span className="spk-raw-pill">16位线性 RAW</span>
            )}
          </div>
          <p className="h5-panel-desc">
            精选 8 款经典胶片 · 81 波段物理显影模拟
          </p>
        </div>
        {activeImage?.styledSrc && (
          <button
            type="button"
            className="h5-mini-outline-btn"
            onClick={onRestoreOriginal}
          >
            <IconRotateCcw size={13} />
            <span>恢复原图</span>
          </button>
        )}
      </div>

      <div className="h5-subtab-content spk-section-stack">
        {/* Curated 8 Film Stock Cards */}
        <div className="spk-film-grid">
          {visibleFilms.map((film) => {
            const active = params.film === film.id;
            return (
              <button
                key={film.id}
                type="button"
                className={`spk-film-card ${active ? 'active' : ''}`}
                onClick={() => handleSelectFilm(film.id)}
              >
                <div className="spk-film-swatch" style={{ background: film.palette[0], color: film.palette[1] }}>
                  <span className="spk-film-brand">{film.brand}</span>
                  {film.iso && <span className="spk-film-iso">ISO {film.iso}</span>}
                </div>
                <div className="spk-film-name">{film.shortName}</div>
                <div className="spk-film-tag">{film.tag}</div>
                {active && <span className="spk-film-check">✓</span>}
              </button>
            );
          })}
        </div>

        {/* Paper selection & quick tone controls */}
        <div className="spk-box">
          <div className="spk-box-row">
            <span className="spk-label">冲印相纸</span>
            <select
              className="spk-select"
              value={params.paper}
              disabled={params.film === 'none' || currentFilm?.type === 'positive'}
              onChange={(e) => onUpdateParams({ paper: e.target.value })}
            >
              {paperOptions.map((opt) => (
                <option key={opt.id} value={opt.id}>
                  {opt.label}
                </option>
              ))}
            </select>
          </div>

          <div className="spk-field-block" style={{ marginBottom: 10 }}>
            <span className="spk-label">测光模式</span>
            <div className="h5-pill-group">
              {[
                { id: 'auto', label: '智能自适应' },
                { id: 'highlight', label: '高光优先' },
                { id: 'average', label: '全局提亮' },
                { id: 'off', label: '关闭测光' }
              ].map((m) => (
                <button
                  key={m.id}
                  type="button"
                  className={`h5-choice-pill ${(params.metering || 'auto') === m.id ? 'active' : ''}`}
                  onClick={() => onUpdateParams({ metering: m.id })}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          <div className="spk-sliders-header">
            <span className="spk-label">暗房显影微调</span>
            <button
              type="button"
              className="spk-reset-link"
              onClick={() =>
                onUpdateParams({
                  darkroomExposure: SPEKTRA_UI_DEFAULTS.darkroomExposure,
                  metering: SPEKTRA_UI_DEFAULTS.metering,
                  highlightProtect: SPEKTRA_UI_DEFAULTS.highlightProtect,
                  shadowLift: SPEKTRA_UI_DEFAULTS.shadowLift,
                  temperature: SPEKTRA_UI_DEFAULTS.temperature,
                  contrast: SPEKTRA_UI_DEFAULTS.contrast,
                  grain: SPEKTRA_UI_DEFAULTS.grain,
                  halation: SPEKTRA_UI_DEFAULTS.halation,
                  vignette: SPEKTRA_UI_DEFAULTS.vignette
                })
              }
            >
              恢复默认
            </button>
          </div>

          <div className="spk-slider-grid">
            {[
              { key: 'darkroomExposure', label: '暗房曝光', min: -3, max: 3, step: 0.1, fmt: (v) => `${v > 0 ? '+' : ''}${Number(v).toFixed(1)} EV` },
              { key: 'highlightProtect', label: '高光保护', min: 0, max: 100, step: 5, fmt: (v) => `${v}%` },
              { key: 'shadowLift', label: '阴影恢复', min: -40, max: 100, step: 5, fmt: (v) => `${v > 0 ? '+' : ''}${v}%` },
              { key: 'temperature', label: '色温冷暖', min: -60, max: 60, step: 2, fmt: (v) => `${v > 0 ? '+' : ''}${v}` },
              { key: 'contrast', label: '反差对比', min: -40, max: 40, step: 2, fmt: (v) => `${v > 0 ? '+' : ''}${v}` },
              { key: 'grain', label: '银盐颗粒', min: 0, max: 100, step: 5, fmt: (v) => `${v}%` },
              { key: 'halation', label: '高光光晕', min: 0, max: 100, step: 5, fmt: (v) => `${v}%` },
              { key: 'vignette', label: '镜头暗角', min: 0, max: 100, step: 5, fmt: (v) => `${v}%` }
            ].map((s) => (
              <label key={s.key} className="spk-slider-item">
                <div className="spk-slider-meta">
                  <span>{s.label}</span>
                  <strong>{s.fmt(params[s.key] ?? 0)}</strong>
                </div>
                <input
                  type="range"
                  min={s.min}
                  max={s.max}
                  step={s.step}
                  value={params[s.key] ?? 0}
                  onChange={(e) => onUpdateParams({ [s.key]: Number(e.target.value) })}
                />
              </label>
            ))}
          </div>
        </div>
      </div>

      {/* Optional source choice when AI image exists & watermark option */}
      <div className="spk-bottom-options">
        {activeImage?.aiRawSrc && (
          <div className="spk-source-row">
            <span className="spk-label">底片输入来源：</span>
            <div className="h5-pill-group">
              {[
                { id: 'original', label: '原始实拍图' },
                { id: 'ai', label: 'AI 重绘图' }
              ].map((s) => (
                <button
                  key={s.id}
                  type="button"
                  className={`h5-choice-pill ${params.sourceType === s.id ? 'active' : ''}`}
                  onClick={() => onUpdateParams({ sourceType: s.id })}
                >
                  {s.label}
                </button>
              ))}
            </div>
          </div>
        )}

        <label className="spk-checkbox-row">
          <input
            type="checkbox"
            checked={Boolean(params.withLeicaWatermark)}
            onChange={(e) => onUpdateParams({ withLeicaWatermark: e.target.checked })}
          />
          <span>底部叠加「闪贴 AI · EXIF」白边摄影水印</span>
        </label>

        <div className="spk-export-res-row">
          <span className="spk-label">导出分辨率</span>
          <div className="h5-pill-group">
            {[
              { val: 2400, label: '2400px 高清' },
              { val: 3600, label: '3600px 超清' },
              { val: 6000, label: '6000px 原图' }
            ].map((opt) => (
              <button
                key={opt.val}
                type="button"
                className={`h5-choice-pill ${(params.exportMaxEdge || 3600) === opt.val ? 'active' : ''}`}
                onClick={() => onUpdateParams({ exportMaxEdge: opt.val })}
              >
                {opt.label}
              </button>
            ))}
          </div>
        </div>
      </div>

      <button
        type="button"
        className="h5-primary-action-btn"
        disabled={isBatchProcessing}
        onClick={onBatchDevelop}
      >
        <IconFilm size={16} />
        <span>
          {isBatchProcessing
            ? '正在高清冲印输出…'
            : isRenderingPreview
              ? '实时预览计算中 · 点击批量冲印'
              : `高清冲印并应用到已选 (${selectedBatchCount} 张)`}
        </span>
      </button>
    </div>
  );
}
