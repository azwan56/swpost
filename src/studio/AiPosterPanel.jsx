import React, { useState } from 'react';

const POSTER_STYLES = [
  { id: 'vogue-mag', icon: '📖', name: '时尚大刊', desc: '极简留白·高级穿插' },
  { id: 'store-card', icon: '☕', name: '探店攻略卡', desc: '胶囊标签·指引小字' },
  { id: 'cinema-3d', icon: '🎬', name: '电影立体字', desc: '光影融合·视觉冲击' },
  { id: 'scrapbook-guide', icon: '📒', name: '手账攻略页', desc: '纸胶带·手写感笔记' }
];

export function AiPosterPanel({
  activeImage,
  apiBase,
  coverTag,
  coverTitle,
  coverSubtitle,
  onChangeTag,
  onChangeTitle,
  onChangeSubtitle,
  aiPosterUri,
  onSetAiPosterUri,
  onDownloadAiPoster,
  onStartLoading,
  onStopLoading,
  onError,
  onToast
}) {
  const [posterStyle, setPosterStyle] = useState('vogue-mag');
  const [targetAspect, setTargetAspect] = useState('original');
  const [extraNotes, setExtraNotes] = useState('');
  const [includeExifStamp, setIncludeExifStamp] = useState(true);

  if (!activeImage) return null;

  const formatExifStamp = () => {
    if (!includeExifStamp || !activeImage.exif) return '';
    const parts = [];
    if (activeImage.exif.dateTime) {
      parts.push(String(activeImage.exif.dateTime).split(' ')[0].replace(/:/g, '.'));
    }
    if (activeImage.exif.device) {
      parts.push(activeImage.exif.device);
    }
    return parts.join(' · ');
  };

  const prepareImage = async (src, maxDim = 1500) => {
    const img = new Image();
    if (!src.startsWith('data:')) img.crossOrigin = 'anonymous';
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = reject;
      img.src = src;
    });
    let w = img.naturalWidth || img.width;
    let h = img.naturalHeight || img.height;
    if (Math.max(w, h) <= maxDim && src.length < 2200000) {
      return { dataUrl: src, width: w, height: h };
    }
    if (w > h && w > maxDim) {
      h = Math.round((h * maxDim) / w);
      w = maxDim;
    } else if (h >= w && h > maxDim) {
      w = Math.round((w * maxDim) / h);
      h = maxDim;
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').drawImage(img, 0, 0, w, h);
    return { dataUrl: canvas.toDataURL('image/jpeg', 0.9), width: w, height: h };
  };

  const handleGeneratePoster = async () => {
    if (!coverTitle || !coverTitle.trim()) {
      onToast('请先填写封面主标题！');
      return;
    }
    onError('');
    onStartLoading('Seedream 5.5 正在渲染原生中文大刊封面');
    try {
      const baseSrc = activeImage.styledSrc || activeImage.src;
      const prepared = await prepareImage(baseSrc, 1500);
      const res = await fetch(`${apiBase}/api/ai/generate-poster`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          image: prepared.dataUrl,
          width: prepared.width,
          height: prepared.height,
          posterStyle,
          tag: coverTag,
          title: coverTitle,
          subtitle: coverSubtitle,
          extraNotes,
          exifText: formatExifStamp(),
          targetAspect
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || 'AI 大刊封面直出失败');

      onSetAiPosterUri(data.image);
      onToast('✨ AI 原生排版大片封面已生成！');
    } catch (err) {
      console.error('[AiPoster]', err);
      onError(err.message || 'AI 大刊封面直出失败');
    } finally {
      onStopLoading();
    }
  };

  return (
    <div className="h5-subtab-content studio-stack">
      <div className="studio-poster-banner">
        <span>✨ Seedream 5.5 原生中文渲染 · 文字与照片光影/景深真实融合</span>
      </div>

      <div className="studio-layout-grid">
        {POSTER_STYLES.map((st) => (
          <button
            key={st.id}
            type="button"
            className={`studio-layout-card ${posterStyle === st.id ? 'active' : ''}`}
            onClick={() => setPosterStyle(st.id)}
          >
            <span className="layout-icon">{st.icon}</span>
            <strong>{st.name}</strong>
            <span>{st.desc}</span>
          </button>
        ))}
      </div>

      <div className="h5-form-stack">
        <div className="h5-field">
          <label>🏷️ 栏目角标</label>
          <input
            type="text"
            className="h5-input"
            value={coverTag}
            onChange={(e) => onChangeTag(e.target.value)}
            placeholder="如：⚡ BREAKING 速报 / ☕ 探店打卡"
          />
        </div>
        <div className="h5-field">
          <label>🔥 封面主标题</label>
          <input
            type="text"
            className="h5-input bold"
            value={coverTitle}
            onChange={(e) => onChangeTitle(e.target.value)}
            placeholder="如：氛围感彻底封神"
          />
        </div>
        <div className="h5-field">
          <label>📝 副标题导读</label>
          <input
            type="text"
            className="h5-input"
            value={coverSubtitle}
            onChange={(e) => onChangeSubtitle(e.target.value)}
            placeholder="如：2026 视觉精选指南 · 建议先马后看"
          />
        </div>
        <div className="h5-field">
          <label>📌 攻略小字标注（选填，发挥 5.5 密集小字渲染）</label>
          <input
            type="text"
            className="h5-input"
            value={extraNotes}
            onChange={(e) => setExtraNotes(e.target.value)}
            placeholder="如：人均¥68 · 必点Dirty · 下午4点窗边绝美"
          />
        </div>

        <div className="spk-box studio-stack-sm">
          <div className="studio-poster-opt-row">
            <span className="spk-label">📐 封面比例</span>
            <div className="h5-pill-group">
              {[
                { id: 'original', label: '原比例' },
                { id: '3:4', label: '3:4' },
                { id: '9:16', label: '9:16' },
                { id: '1:1', label: '1:1' }
              ].map((r) => (
                <button
                  key={r.id}
                  type="button"
                  className={`h5-choice-pill ${targetAspect === r.id ? 'active' : ''}`}
                  onClick={() => setTargetAspect(r.id)}
                >
                  {r.label}
                </button>
              ))}
            </div>
          </div>

          {activeImage.exif && (
            <label className="spk-checkbox-row">
              <input
                type="checkbox"
                checked={includeExifStamp}
                onChange={(e) => setIncludeExifStamp(e.target.checked)}
              />
              <span>角落自动排入拍摄日期/设备小字（{formatExifStamp() || '无EXIF'}）</span>
            </label>
          )}
        </div>
      </div>

      <button
        type="button"
        className="h5-primary-action-btn indigo"
        onClick={handleGeneratePoster}
      >
        ✨ Seedream 5.5 直出大刊封面
      </button>

      {aiPosterUri && (
        <div className="studio-poster-actions">
          <button
            type="button"
            className="btn btn-secondary edit-half-btn"
            onClick={() => onSetAiPosterUri('')}
          >
            ↩️ 切回模板封面
          </button>
          <button
            type="button"
            className="h5-primary-action-btn edit-grow-btn"
            onClick={onDownloadAiPoster}
          >
            📥 导出当前 AI 大刊封面
          </button>
        </div>
      )}
    </div>
  );
}
