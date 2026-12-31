import { useContext, useEffect, useRef, useState } from 'react';
import type { ProfileRecord } from '../../shared/types.js';
import { ApiClientError, api } from '../lib/api.js';
import { useSheet } from '../lib/hooks.js';
import { WorkspaceHere } from '../lib/use-workspaces.js';
import { SwitchRow } from './Choices.js';
import { MAC_IS_AWAY } from './ais/AiPage.js';
import { CloseIcon, TrashIcon } from './Icons.js';

interface ProfileSheetProps {
  open: boolean;
  /** Null until the Mac has said them. */
  profiles: ProfileRecord[] | null;
  online: boolean;
  activeThreadProfileId: string | null;
  activeThreadUseUserProfile: boolean;
  hasConversation: boolean;
  /** "About you" or "Your projects" was tapped. The notes about the owner open right away, and new ones begin with it. */
  startWith: ProfileRecord['kind'];
  onClose: () => void;
  onProfilesChanged: () => Promise<void>;
  onUpdateThreadProfile: (profileId: string | null, useUserProfile: boolean) => Promise<void>;
  onToast: (msg: string) => void;
}

export function ProfileSheet({
  open,
  profiles: known,
  online,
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
  const { overview: workspaces } = useContext(WorkspaceHere);
  const isAboutYou = (one: ProfileRecord) => one.kind === 'user_default';
  const profiles = known ? [...known.filter(isAboutYou), ...known.filter((one) => !isAboutYou(one))] : [];
  const formRef = useRef<HTMLFormElement | null>(null);
  /** The notes as they were when they were opened here. */
  const [editing, setEditing] = useState<ProfileRecord | null>(null);
  const editingId = editing?.id ?? null;
  const [name, setName] = useState('');
  const [kind, setKind] = useState<'user_default' | 'project'>('project');
  const [contentMd, setContentMd] = useState('');
  const [saving, setSaving] = useState(false);

  // Only when it opens, and what was typed before stays what it was.
  useEffect(() => {
    const isTyped = editing ? isChanged(editing) : name !== '' || contentMd !== '';
    if (!open || !known || isTyped) return;
    const aboutYou = known.find(isAboutYou);
    resetForm();
    if (startWith === 'user_default' && aboutYou) startEdit(aboutYou);
    else setKind(aboutYou ? 'project' : startWith);
  }, [open, known !== null]);

  // Another device was faster, and nothing is typed here yet.
  useEffect(() => {
    const now = editing && known?.find((one) => one.id === editing.id);
    if (now && now.updatedAt !== editing.updatedAt && !isChanged(editing)) startEdit(now);
    // The form for the first notes about the owner stands open, and there are some by now.
    const aboutYou = startWith === 'user_default' && kind === 'user_default' && known?.find(isAboutYou);
    if (open && aboutYou && !editing && name === '' && contentMd === '') startEdit(aboutYou);
  }, [known]);

  const maxChars = kind === 'user_default' ? 2000 : 4000;

  const isChanged = (from: ProfileRecord) => name !== from.name || contentMd !== from.contentMd;

  const resetForm = () => {
    setEditing(null);
    setName('');
    setKind('project');
    setContentMd('');
  };

  const startEdit = (p: ProfileRecord) => {
    setEditing(p);
    setName(p.name);
    setKind(p.kind);
    setContentMd(p.contentMd);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim() || !contentMd.trim()) return;
    setSaving(true);
    try {
      if (editing) {
        await api.updateProfile(editing.id, {
          name: name.trim(),
          contentMd: contentMd.slice(0, maxChars),
          basedOn: editing.updatedAt,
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
      if (editing && err instanceof ApiClientError && err.status === 409) {
        // The words stay as they were typed here, and the owner says which ones count.
        const now = (await api.listProfiles().catch(() => [])).find(({ id }) => id === editing.id);
        if (now) setEditing(now);
      }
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
              hint={`Off: the notes about you and everything that is remembered stay out of this conversation.${
                workspaces?.setup ? ' With a workspace on they stay out until you let them in.' : ''
              }`}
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

        {!known && (
          <p className="notice-box" role="status">
            {online ? 'Loading…' : MAC_IS_AWAY}
          </p>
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
                    <button
                      type="button"
                      className="pill-btn"
                      aria-label={`Edit ${p.name}`}
                      onClick={() => {
                        startEdit(p);
                        // It stands below all of them, so it comes into view.
                        formRef.current?.focus();
                      }}
                    >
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
        <form
          ref={formRef}
          onSubmit={handleSave}
          className="settings-card"
          aria-labelledby="profile-form-title"
          tabIndex={-1}
          hidden={!known}
        >
          <div id="profile-form-title" className="option-card-title">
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
