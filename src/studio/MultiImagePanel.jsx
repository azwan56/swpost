import React, { useState } from 'react';
import { ASPECT_RATIOS } from '../editor/imageEditUtils.js';

const COLLAGE_LAYOUTS = [
  { id: 'polaroid-desk', icon: '📸', name: '拍立得桌面', desc: '复古白框散落光影' },
  { id: 'magazine-spread', icon: '📖', name: '大刊跨页', desc: '现代网格留白排版' },
  { id: 'film-contact', icon: '🎞️', name: '胶片印样', desc: '35mm暗房齿孔序列' },
  { id: 'travel-diary', icon: '📒', name: '手账拼贴', desc: '撕边胶带手绘风' }
];

export function MultiImagePanel({
  uploadedImages,
  activeIdx,
  apiBase,
  onTriggerUpload,
  onApplyToneSync,
  onAddGeneratedResult,
  onStartLoading,
  onStopLoading,
  onError,
  onToast
}) {
  const [mode, setMode] = useState('collage'); // 'tone_sync' | 'collage' | 'scene_fusion'
  const [collageLayout, setCollageLayout] = useState('polaroid-desk');
  const [targetAspect, setTargetAspect] = useState('3:4');
  const [multiPrompt, setMultiPrompt] = useState('');
  const [subjectIdx, setSubjectIdx] = useState(0);
  const [sceneIdx, setSceneIdx] = useState(1);

  const prepareImage = async (src, maxDim = 1400) => {
    const img = new Image();
    if (!src.startsWith('data:')) img.crossOrigin = 'anonymous';
    await new Promise((resolve, reject) => {
      img.onload = resolve;
      img.onerror = reject;
      img.src = src;
    });
    let w = img.naturalWidth || img.width;
    let h = img.naturalHeight || img.height;
    if (Math.max(w, h) <= maxDim && src.length < 1800000) {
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

  if (uploadedImages.length < 2) {
    return (
      <div className="h5-panel-card studio-multi-panel">
        <div className="h5-panel-header">
          <div>
            <h2 className="h5-panel-title">🔗 多图视觉联动（Seedream 5.5）</h2>
            <p className="h5-panel-desc">套图统一色调 · 杂志拍立得拼贴 · 跨图人景融合</p>
          </div>
        </div>
        <div className="studio-empty-multi">
          <div className="studio-empty-icon">🖼️➕🖼️</div>
          <h3>再上传至少 1 张照片即可解锁多图联动</h3>
          <p>支持将 2–4 张照片自动统一成同一组氛围色调、排版成杂志跨页/拍立得拼贴，或把人物融合进另一张风景照中。</p>
          <button
            type="button"
            className="h5-primary-action-btn indigo"
            onClick={onTriggerUpload}
          >
            ➕ 从相册再选照片 ({uploadedImages.length}/4)
          </button>
        </div>
      </div>
    );
  }

  const refImage = uploadedImages[activeIdx] || uploadedImages[0];
  const otherImages = uploadedImages.filter((img) => img.id !== refImage.id);

  const handleToneSyncAll = async () => {
    if (!refImage || otherImages.length === 0) return;
    onError('');
    onStartLoading(`正在对齐 ${otherImages.length} 张照片色调至第 ${activeIdx + 1} 张`);
    try {
      const refPrepared = await prepareImage(refImage.styledSrc || refImage.src, 1280);
      for (let i = 0; i < otherImages.length; i++) {
        const target = otherImages[i];
        onStartLoading(`套图色调统一 (${i + 1}/${otherImages.length})`);
        const targetPrepared = await prepareImage(target.src, 1400);
        const res = await fetch(`${apiBase}/api/ai/multi-image`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            mode: 'tone_sync',
            images: [targetPrepared.dataUrl, refPrepared.dataUrl],
            width: targetPrepared.width,
            height: targetPrepared.height,
            prompt: multiPrompt
          })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || '套图色调统一失败');
        onApplyToneSync(target.id, data.image);
      }
      onToast(`✨ 已将另外 ${otherImages.length} 张照片色调统一到当前主图！`);
    } catch (err) {
      console.error('[ToneSync]', err);
      onError(err.message || '套图色调统一失败');
    } finally {
      onStopLoading();
    }
  };

  const handleGenerateCollage = async () => {
    onError('');
    onStartLoading(`Seedream 5.5 正在生成 ${uploadedImages.length} 图创意拼贴`);
    try {
      const prepared = await Promise.all(
        uploadedImages.slice(0, 4).map((img) => prepareImage(img.styledSrc || img.src, 1100))
      );
      const res = await fetch(`${apiBase}/api/ai/multi-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'collage',
          images: prepared.map((p) => p.dataUrl),
          layout: collageLayout,
          targetAspect,
          prompt: multiPrompt
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '创意拼贴失败');
      onAddGeneratedResult(data.image, data.width, data.height, `🧩 ${COLLAGE_LAYOUTS.find((l) => l.id === collageLayout)?.name || '多图拼贴'}`);
      onToast('✨ 多图创意拼贴已生成！');
    } catch (err) {
      console.error('[Collage]', err);
      onError(err.message || '创意拼贴失败');
    } finally {
      onStopLoading();
    }
  };

  const handleSceneFusion = async () => {
    const safeSubj = uploadedImages[subjectIdx] || uploadedImages[0];
    const safeScene = uploadedImages[sceneIdx] || uploadedImages[1] || uploadedImages[0];
    if (safeSubj.id === safeScene.id) {
      onToast('请选择两张不同的照片（一张主体、一张目标背景）');
      return;
    }
    onError('');
    onStartLoading('Seedream 5.5 正在进行跨图人景光影融合');
    try {
      const [subjPrep, scenePrep] = await Promise.all([
        prepareImage(safeSubj.styledSrc || safeSubj.src, 1400),
        prepareImage(safeScene.styledSrc || safeScene.src, 1400)
      ]);
      const res = await fetch(`${apiBase}/api/ai/multi-image`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: 'scene_fusion',
          images: [subjPrep.dataUrl, scenePrep.dataUrl],
          width: scenePrep.width,
          height: scenePrep.height,
          prompt: multiPrompt
        })
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || '人景融合失败');
      onAddGeneratedResult(data.image, data.width, data.height, '🌆 AI 人景融合');
      onToast('✨ 跨图人景融合大片已生成！');
    } catch (err) {
      console.error('[SceneFusion]', err);
      onError(err.message || '人景融合失败');
    } finally {
      onStopLoading();
    }
  };

  const safeSubjIdx = Math.min(subjectIdx, uploadedImages.length - 1);
  const safeSceneIdx = Math.min(sceneIdx, uploadedImages.length - 1);

  return (
    <div className="h5-panel-card studio-multi-panel">
      <div className="h5-panel-header">
        <div>
          <h2 className="h5-panel-title">🔗 多图视觉联动（Seedream 5.5）</h2>
          <p className="h5-panel-desc">将当前 {uploadedImages.length} 张照片进行套图调色统一、杂志拼贴或人景融合</p>
        </div>
      </div>

      <div className="h5-subtab-bar">
        {[
          { id: 'collage', label: '🧩 创意拼贴' },
          { id: 'tone_sync', label: '🎨 色调统一' },
          { id: 'scene_fusion', label: '🌆 人景融合' }
        ].map((tab) => (
          <button
            key={tab.id}
            type="button"
            className={`h5-subtab-pill ${mode === tab.id ? 'active' : ''}`}
            onClick={() => setMode(tab.id)}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {mode === 'collage' && (
        <div className="h5-subtab-content studio-stack">
          <div className="studio-layout-grid">
            {COLLAGE_LAYOUTS.map((l) => (
              <button
                key={l.id}
                type="button"
                className={`studio-layout-card ${collageLayout === l.id ? 'active' : ''}`}
                onClick={() => setCollageLayout(l.id)}
              >
                <span className="layout-icon">{l.icon}</span>
                <strong>{l.name}</strong>
                <span>{l.desc}</span>
              </button>
            ))}
          </div>

          <div className="spk-box studio-stack-sm">
            <span className="spk-label">📐 拼贴成片比例</span>
            <div className="h5-pill-group">
              {ASPECT_RATIOS.slice(0, 4).map((r) => (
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
            <input
              type="text"
              className="h5-input"
              value={multiPrompt}
              onChange={(e) => setMultiPrompt(e.target.value)}
              placeholder="选填：拼贴主题或点缀（如“周末咖啡探店记忆、加入极简日期标签”）"
            />
          </div>

          <button
            type="button"
            className="h5-primary-action-btn indigo"
            onClick={handleGenerateCollage}
          >
            ✨ 一键合成 {uploadedImages.length} 图创意拼贴
          </button>
        </div>
      )}

      {mode === 'tone_sync' && (
        <div className="h5-subtab-content studio-stack">
          <div className="studio-sync-preview">
            <div className="studio-sync-ref">
              <span className="sync-badge">参考主色调 · 第 {activeIdx + 1} 张</span>
              <img src={refImage.styledSrc || refImage.src} alt="参考图" />
            </div>
            <div className="studio-sync-arrow">➔</div>
            <div className="studio-sync-targets">
              <span className="sync-badge">待统一 {otherImages.length} 张</span>
              <div className="sync-target-thumbs">
                {otherImages.map((img) => (
                  <img key={img.id} src={img.styledSrc || img.src} alt="待统一" />
                ))}
              </div>
            </div>
          </div>

          <div className="spk-box studio-stack-sm">
            <p className="studio-note">
              将上方另外 <strong>{otherImages.length}</strong> 张照片的色彩氛围、冷暖色温与光影质感对齐到当前选中的第 <strong>{activeIdx + 1}</strong> 张参考图（点击顶部胶片条可切换参考主图）。
            </p>
            <input
              type="text"
              className="h5-input"
              value={multiPrompt}
              onChange={(e) => setMultiPrompt(e.target.value)}
              placeholder="选填：调色偏重（如“保留胶片温暖通透感”）"
            />
          </div>

          <button
            type="button"
            className="h5-primary-action-btn"
            onClick={handleToneSyncAll}
          >
            🎨 一键统一整组照片色调 ({otherImages.length} 张)
          </button>
        </div>
      )}

      {mode === 'scene_fusion' && (
        <div className="h5-subtab-content studio-stack">
          <div className="studio-fusion-picker">
            <div className="fusion-slot">
              <span className="sync-badge">图A · 人物/主体</span>
              <div className="fusion-thumb-list">
                {uploadedImages.map((img, idx) => (
                  <button
                    key={img.id}
                    type="button"
                    className={`fusion-thumb-btn ${safeSubjIdx === idx ? 'active' : ''}`}
                    onClick={() => setSubjectIdx(idx)}
                  >
                    <img src={img.styledSrc || img.src} alt={`图${idx + 1}`} />
                    <span>{idx + 1}</span>
                  </button>
                ))}
              </div>
            </div>

            <button
              type="button"
              className="fusion-swap-btn"
              title="互换主体与背景"
              onClick={() => {
                setSubjectIdx(safeSceneIdx);
                setSceneIdx(safeSubjIdx);
              }}
            >
              ⇄
            </button>

            <div className="fusion-slot">
              <span className="sync-badge">图B · 目标场景</span>
              <div className="fusion-thumb-list">
                {uploadedImages.map((img, idx) => (
                  <button
                    key={img.id}
                    type="button"
                    className={`fusion-thumb-btn ${safeSceneIdx === idx ? 'active' : ''}`}
                    onClick={() => setSceneIdx(idx)}
                  >
                    <img src={img.styledSrc || img.src} alt={`图${idx + 1}`} />
                    <span>{idx + 1}</span>
                  </button>
                ))}
              </div>
            </div>
          </div>

          <input
            type="text"
            className="h5-input"
            value={multiPrompt}
            onChange={(e) => setMultiPrompt(e.target.value)}
            placeholder="选填：站位与光影提示（如“人物自然站在靠右侧，迎着晚霞光线”）"
          />

          <button
            type="button"
            className="h5-primary-action-btn indigo"
            onClick={handleSceneFusion}
          >
            🌆 将图 {safeSubjIdx + 1} 主体融入图 {safeSceneIdx + 1} 场景
          </button>
        </div>
      )}
    </div>
  );
}
