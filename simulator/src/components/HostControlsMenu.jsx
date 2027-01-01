import React, { useEffect, useRef, useState } from 'react';
import './HostControlsMenu.css';

// WeChat-style capsule: dots open host controls (or custom host bottom sheet via
// `onMenuClick`), the right ring sends the app to the background.
function HostControlsMenu({
  enabled,
  onBackground,
  onReload,
  onShare,
  shareEnabled = true,
  onMenuClick,
  recording = false,
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const controlsRef = useRef(null);

  useEffect(() => {
    if (!menuOpen) return undefined;
    const closeMenu = (event) => {
      if (!controlsRef.current?.contains(event.target)) setMenuOpen(false);
    };
    document.addEventListener('pointerdown', closeMenu);
    return () => document.removeEventListener('pointerdown', closeMenu);
  }, [menuOpen]);

  const runMenuAction = (action) => () => {
    setMenuOpen(false);
    action();
  };

  return (
    <div className="td-host-controls" ref={controlsRef}>
      <div className="td-capsule">
        <button
          type="button"
          className="td-capsule-menu"
          disabled={!enabled}
          aria-label="Host controls"
          aria-haspopup={onMenuClick ? 'dialog' : 'menu'}
          aria-expanded={onMenuClick ? undefined : menuOpen}
          title="更多"
          onClick={() => {
            if (onMenuClick) {
              onMenuClick();
            } else {
              setMenuOpen((open) => !open);
            }
          }}
        >
          <span
            className={recording ? 'td-capsule-dots is-recording' : 'td-capsule-dots'}
            aria-hidden="true"
          >
            <i /><i /><i />
          </span>
        </button>
        {onBackground ? (
          <>
            <span className="td-capsule-divider" aria-hidden="true" />
            <button
              type="button"
              className="td-capsule-background"
              disabled={!enabled}
              aria-label="Background app"
              title="退回后台"
              onClick={onBackground}
            >
              <span className="td-capsule-ring" aria-hidden="true" />
            </button>
          </>
        ) : null}
      </div>
      {!onMenuClick && menuOpen ? (
        <div className="td-nav-menu" role="menu">
          <div className="td-nav-menu-head">Host controls</div>
          {onBackground ? (
            <button type="button" role="menuitem" disabled={!enabled} onClick={runMenuAction(onBackground)}>
              <span>App list</span>
            </button>
          ) : null}
          {onShare && shareEnabled ? (
            <button type="button" role="menuitem" disabled={!enabled} onClick={runMenuAction(onShare)}>
              <span>Share</span>
            </button>
          ) : null}
          <div className="td-nav-menu-sep" />
          <button type="button" role="menuitem" disabled={!enabled} onClick={runMenuAction(onReload)}>
            <span>Reload runtime</span>
          </button>
        </div>
      ) : null}
    </div>
  );
}

export default HostControlsMenu;
