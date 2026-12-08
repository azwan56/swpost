/* SPDX-License-Identifier: GPL-3.0-or-later */
import React, { useEffect, useMemo, useState } from 'react';
import {
  CURATED_FILM_IDS,
  defaultPaperForFilm,
  loadSpektraCatalog
} from './catalog.js';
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

  useEffect(() => {
    loadSpektraCatalog(import.meta.env.BASE_URL || '/')
      .then(setCatalog)
      .catch((err) => console.warn('[SpektraPanel] catalog load error:', err));
  }, []);

  const visibleFilms = useMemo(() => {
    const allFilms = catalog?.films || [];
    const byId = new Map(allFilms.map((f) => [f.id, f]));
    return CURATED_FILM_IDS.map((id) => byId.get(id)).filter(Boolean);
  }, [catalog]);

  const handleSelectFilm = (filmId) => {
    const nextPaper = catalog ? defaultPaperForFilm(catalog, filmId, params.paper) : params.paper;
    onUpdateParams({ film: filmId, paper: nextPaper, border: false, dateOn: false });
  };

  const engineBadge =
    isRenderingPreview || isBatchProcessing
      ? { text: '云端显影中…', cls: 'loading' }
      : { text: '云端暗房引擎', cls: 'ready' };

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
            精选 8 款经典胶片 · 云端 81 波段物理显影（切换界面不中断）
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
            ? '正在云端冲印…'
            : isRenderingPreview
              ? `云端显影预览中 · 点击批量应用 (${selectedBatchCount} 张)`
              : `云端高清冲印并应用到已选 (${selectedBatchCount} 张)`}
        </span>
      </button>
    </div>
  );
}
