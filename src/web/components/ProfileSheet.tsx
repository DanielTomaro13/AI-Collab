import { useEffect, useRef, useState } from 'react';
import type { ProfileRecord } from '../../shared/types.js';
import { api } from '../lib/api.js';
import { CloseIcon, TrashIcon } from './Icons.js';

interface ProfileSheetProps {
  open: boolean;
  profiles: ProfileRecord[];
  activeThreadProfileId: string | null;
  activeThreadUseUserProfile: boolean;
  onClose: () => void;
  onProfilesChanged: () => Promise<void>;
  onUpdateThreadProfile: (profileId: string | null, useUserProfile: boolean) => Promise<void>;
  onToast: (msg: string) => void;
}

export function ProfileSheet({
  open,
  profiles,
  activeThreadProfileId,
  activeThreadUseUserProfile,
  onClose,
  onProfilesChanged,
  onUpdateThreadProfile,
  onToast,
}: ProfileSheetProps) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'user_default' | 'project'>('project');
  const [contentMd, setContentMd] = useState('');
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    if (open && !dialog.open) {
      dialog.showModal();
    } else if (!open && dialog.open) {
      dialog.close();
    }
  }, [open]);

  const maxChars = kind === 'user_default' ? 2000 : 4000;

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setKind('project');
    setContentMd('');
  };

  const startEdit = (p: ProfileRecord) => {
    setEditingId(p.id);
    setName(p.name);
    setKind(p.kind);
    setContentMd(p.contentMd);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !contentMd.trim()) return;
    setSaving(true);
    try {
      if (editingId) {
        await api.updateProfile(editingId, {
          name: name.trim(),
          contentMd: contentMd.slice(0, maxChars),
        });
        onToast('Profile updated');
      } else {
        await api.createProfile({
          name: name.trim(),
          kind,
          contentMd: contentMd.slice(0, maxChars),
        });
        onToast('Profile created');
      }
      resetForm();
      await onProfilesChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to save profile');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await api.deleteProfile(id);
      if (editingId === id) resetForm();
      onToast('Profile deleted');
      await onProfilesChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Failed to delete profile');
    }
  };

  const projectProfiles = profiles.filter((p) => p.kind === 'project');

  return (
    <dialog
      ref={dialogRef}
      className="sheet-dialog"
      aria-labelledby="profile-sheet-title"
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
      onClick={(e) => {
        if (e.target === dialogRef.current) onClose();
      }}
    >
      <div className="sheet-header">
        <h2 id="profile-sheet-title" className="sheet-title">
          Context Profiles
        </h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close profiles">
          <CloseIcon />
        </button>
      </div>

      <div className="sheet-body">
        <p className="option-card-desc">
          Stored strictly inside your local AI-Collab SQLite DB—zero leakage into standalone Claude,
          Grok, or Antigravity apps.
        </p>

        {/* Active Thread Binding */}
        <div className="settings-card">
          <div className="field-label">Active Thread Context</div>
          <label className="settings-row">
            <span>Include User Default Profile</span>
            <input
              type="checkbox"
              checked={activeThreadUseUserProfile}
              onChange={(e) =>
                void onUpdateThreadProfile(activeThreadProfileId, e.target.checked)
              }
            />
          </label>
          <select
            aria-label="Project profile for current thread"
            className="field-input"
            value={activeThreadProfileId ?? ''}
            onChange={(e) =>
              void onUpdateThreadProfile(e.target.value || null, activeThreadUseUserProfile)
            }
          >
            <option value="">No project profile attached</option>
            {projectProfiles.map((p) => (
              <option key={p.id} value={p.id}>
                {p.name}
              </option>
            ))}
          </select>
        </div>

        {/* Existing Profiles */}
        {profiles.length > 0 && (
          <div className="option-grid">
            {profiles.map((p) => (
              <div key={p.id} className="settings-card">
                <div className="settings-row">
                  <div>
                    <div className="option-card-title">{p.name}</div>
                    <span className="role-pill">
                      {p.kind === 'user_default' ? 'User Default' : 'Project Brief'}
                    </span>
                  </div>
                  <div className="top-bar-actions">
                    <button type="button" className="pill-btn" onClick={() => startEdit(p)}>
                      Edit
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      onClick={() => void handleDelete(p.id)}
                      aria-label={`Delete ${p.name}`}
                    >
                      <TrashIcon />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Create / Edit Form */}
        <form onSubmit={handleSave} className="settings-card">
          <div className="option-card-title">
            {editingId ? 'Edit Profile' : 'New Profile'}
          </div>

          <div className="field-group">
            <label htmlFor="profile-name" className="field-label">
              Name
            </label>
            <input
              id="profile-name"
              type="text"
              className="field-input"
              maxLength={80}
              placeholder="e.g. Personal Preferences or AI-Collab Repo"
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </div>

          {!editingId && (
            <div className="field-group">
              <span className="field-label">Kind</span>
              <div className="segmented-control">
                <button
                  type="button"
                  className={kind === 'project' ? 'segmented-btn active' : 'segmented-btn'}
                  onClick={() => setKind('project')}
                >
                  Project (4k)
                </button>
                <button
                  type="button"
                  className={kind === 'user_default' ? 'segmented-btn active' : 'segmented-btn'}
                  onClick={() => setKind('user_default')}
                >
                  User Default (2k)
                </button>
              </div>
            </div>
          )}

          <div className="field-group">
            <div className="field-label">
              <span>Context Markdown</span>
              <span>
                {contentMd.length} / {maxChars}
              </span>
            </div>
            <textarea
              className="field-textarea"
              maxLength={maxChars}
              placeholder="Concise stack, preferences, constraints..."
              value={contentMd}
              onChange={(e) => setContentMd(e.target.value)}
              required
            />
          </div>

          <div className="turn-followups">
            <button type="submit" className="btn-primary" disabled={saving}>
              {saving ? 'Saving…' : editingId ? 'Update Profile' : 'Create Profile'}
            </button>
            {editingId && (
              <button type="button" className="btn-secondary" onClick={resetForm}>
                Cancel Edit
              </button>
            )}
          </div>
        </form>
      </div>
    </dialog>
  );
}
