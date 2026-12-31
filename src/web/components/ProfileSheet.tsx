import { useEffect, useState } from 'react';
import type { ProfileRecord } from '../../shared/types.js';
import { api } from '../lib/api.js';
import { useSheet } from '../lib/hooks.js';
import { SwitchRow } from './Choices.js';
import { CloseIcon, TrashIcon } from './Icons.js';

interface ProfileSheetProps {
  open: boolean;
  profiles: ProfileRecord[];
  activeThreadProfileId: string | null;
  activeThreadUseUserProfile: boolean;
  hasConversation: boolean;
  /** What new notes are about to begin with: "About you" or "Your projects" was tapped. */
  startWith: ProfileRecord['kind'];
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
  hasConversation,
  startWith,
  onClose,
  onProfilesChanged,
  onUpdateThreadProfile,
  onToast,
}: ProfileSheetProps) {
  const dialogRef = useSheet(open);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'user_default' | 'project'>('project');
  const [contentMd, setContentMd] = useState('');
  const [saving, setSaving] = useState(false);

  // Only when it opens, and what was typed before stays what it was.
  useEffect(() => {
    if (!open || editingId || name !== '' || contentMd !== '') return;
    setKind(profiles.some((one) => one.kind === 'user_default') ? 'project' : startWith);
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
        onToast('Saved');
      } else {
        await api.createProfile({
          name: name.trim(),
          kind,
          contentMd: contentMd.slice(0, maxChars),
        });
        onToast('Saved');
      }
      resetForm();
      await onProfilesChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not save that. Try again.');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      await api.deleteProfile(id);
      if (editingId === id) resetForm();
      onToast('Deleted');
      await onProfilesChanged();
    } catch (err) {
      onToast(err instanceof Error ? err.message : 'Could not delete that. Try again.');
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
          About you and your projects
        </h2>
        <button type="button" className="icon-btn" onClick={onClose} aria-label="Close">
          <CloseIcon />
        </button>
      </div>

      <div className="sheet-body">
        <p className="option-card-desc">
          Short notes the agents read together with your messages. They are kept on your Mac and are
          not saved in your Claude, Grok, Antigravity or ChatGPT account settings.
        </p>

        {hasConversation && (
          <div className="settings-card">
            <h3 className="card-heading">In this conversation</h3>
            <SwitchRow
              title="Use what is known about me"
              hint="Off: the notes about you and everything that is remembered stay out of this conversation."
              checked={activeThreadUseUserProfile}
              onChange={(on) => void onUpdateThreadProfile(activeThreadProfileId, on)}
            />
            <select
              aria-label="Project notes for this conversation"
              className="field-input"
              value={activeThreadProfileId ?? ''}
              onChange={(e) =>
                void onUpdateThreadProfile(e.target.value || null, activeThreadUseUserProfile)
              }
            >
              <option value="">No project notes</option>
              {projectProfiles.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </div>
        )}

        {/* Existing Profiles */}
        {profiles.length > 0 && (
          <div className="option-grid">
            {profiles.map((p) => (
              <div key={p.id} className="settings-card">
                <div className="settings-row">
                  <div>
                    <div className="option-card-title">{p.name}</div>
                    <span className="role-pill">
                      {p.kind === 'user_default' ? 'About you' : 'Project'}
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
            {editingId ? 'Edit notes' : 'New notes'}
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
              placeholder={kind === 'user_default' ? 'For example: About me' : 'For example: My online shop'}
              value={name}
              onChange={(e) => setName(e.target.value)}
              required
            />
          </div>

          {!editingId && (
            <div className="field-group">
              <span className="field-label">What are they about?</span>
              <div className="segmented-control">
                <button
                  type="button"
                  aria-pressed={kind === 'project'}
                  className={kind === 'project' ? 'segmented-btn active' : 'segmented-btn'}
                  onClick={() => setKind('project')}
                >
                  A project
                </button>
                <button
                  type="button"
                  aria-pressed={kind === 'user_default'}
                  className={kind === 'user_default' ? 'segmented-btn active' : 'segmented-btn'}
                  onClick={() => setKind('user_default')}
                >
                  Me
                </button>
              </div>
            </div>
          )}

          <div className="field-group">
            <div className="field-label">
              <span>Notes</span>
              <span>
                {contentMd.length} / {maxChars}
              </span>
            </div>
            <textarea
              className="field-textarea"
              maxLength={maxChars}
              aria-label="Notes"
              placeholder="What the agents should always know"
              value={contentMd}
              onChange={(e) => setContentMd(e.target.value)}
              required
            />
          </div>

          <div className="turn-followups">
            <button type="submit" className="btn-primary" disabled={saving}>
              {saving ? 'Saving…' : 'Save'}
            </button>
            {editingId && (
              <button type="button" className="btn-secondary" onClick={resetForm}>
                Cancel
              </button>
            )}
          </div>
        </form>
      </div>
    </dialog>
  );
}
