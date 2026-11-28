import React, { useEffect, useState } from 'react';
import { Film, FolderDown, Mic, Moon, Sun } from 'lucide-react';
import {
  ExportedVideoRecord,
  SavedVoiceProfile,
  VideoProject,
} from './types';
import {
  deleteExportedVideo,
  listExportedVideos,
  loadActiveVoiceProfileId,
  loadSavedProject,
  loadVoiceProfiles,
  saveActiveVoiceProfileId,
  saveCurrentProject,
  saveExportedVideo,
  saveVoiceProfiles,
} from './utils/storage';
import { VoiceStudio } from './components/VoiceStudio';
import { VideoDirector } from './components/VideoDirector';
import { ExportsLibrary } from './components/ExportsLibrary';
import {
  OfflineIndicator,
  PWAInstallButton,
} from './components/PWAInstallButton';

type AppTab = 'voice' | 'video' | 'exports';

const DEFAULT_PROJECT: VideoProject = {
  id: 'proj-default',
  title: 'From Kolkata to Global — My Story',
  topic:
    'Building ambitious global products while speaking in an authentic American cadence that preserves my natural vocal warmth.',
  aspectRatio: '16:9',
  targetDurationSec: 60,
  showCaptions: true,
  showLowerThirds: true,
  ambientBedEnabled: true,
  ambientVolume: 0.14,
  createdAt: Date.now(),
  scenes: [
    {
      id: 'scene-init-1',
      index: 0,
      title: 'The Origin Story',
      durationSec: 15,
      narrationText:
        'Every creator has a unique voice shaped by where they grew up, yet global audiences connect fastest when your message lands with effortless clarity.',
      captionText:
        'Every creator has a unique voice, yet global clarity unlocks worldwide reach.',
      lowerThirdLabel: 'Chapter 01 · Authentic Voice',
      visualPrompt: 'Dawn light over modern skyline with subtle atmospheric depth',
      sceneType: 'cinematic-horizon',
      cameraMotion: 'zoom-in',
      palette: 'slate-amber',
      transition: 'crossfade',
    },
    {
      id: 'scene-init-2',
      index: 1,
      title: 'Keeping Your Throat Tone',
      durationSec: 15,
      narrationText:
        'Instead of replacing who you are with a generic robotic voice, preserving your chest warmth and vocal-tract resonance keeps your personality intact.',
      captionText:
        'Preserving your chest warmth and throat resonance keeps your identity intact.',
      lowerThirdLabel: 'Chapter 02 · Vocal Identity',
      visualPrompt: 'Harmonic sound waves pulsing inside a dark acoustic studio',
      sceneType: 'waveform-stage',
      cameraMotion: 'drift',
      palette: 'midnight-cyan',
      transition: 'dissolve',
    },
    {
      id: 'scene-init-3',
      index: 2,
      title: 'Long-Form Storytelling',
      durationSec: 15,
      narrationText:
        'Combine multi-minute narration with dynamic scenes, custom photos, and crisp subtitles ready for YouTube, Instagram Reels, and Android sharing.',
      captionText:
        'Multi-minute storytelling ready for YouTube, Reels, and Android.',
      lowerThirdLabel: 'Chapter 03 · Ready to Publish',
      visualPrompt: 'Flowing particle ribbons in warm amber and slate',
      sceneType: 'neural-particles',
      cameraMotion: 'pan-right',
      palette: 'warm-editorial',
      transition: 'crossfade',
    },
  ],
};

export function App() {
  const [activeTab, setActiveTab] = useState<AppTab>('voice');
  const [darkMode, setDarkMode] = useState<boolean>(() => {
    try {
      const saved = localStorage.getItem('swarreel_theme');
      if (saved === 'light') return false;
      return true; // studio dark default
    } catch {
      return true;
    }
  });

  const [profiles, setProfiles] = useState<SavedVoiceProfile[]>(() =>
    loadVoiceProfiles()
  );
  const [activeProfileId, setActiveProfileId] = useState<string | null>(() =>
    loadActiveVoiceProfileId()
  );
  const [project, setProject] = useState<VideoProject>(
    () => loadSavedProject() || DEFAULT_PROJECT
  );
  const [exportsList, setExportsList] = useState<ExportedVideoRecord[]>([]);

  const [incomingVoice, setIncomingVoice] = useState<{
    script: string;
    audioBuffer: AudioBuffer;
    wavBlob: Blob;
    profile: SavedVoiceProfile | null;
  } | null>(null);

  useEffect(() => {
    document.documentElement.classList.toggle('dark', darkMode);
    try {
      localStorage.setItem('swarreel_theme', darkMode ? 'dark' : 'light');
    } catch {
      // ignore
    }
  }, [darkMode]);

  useEffect(() => {
    listExportedVideos().then(setExportsList);
  }, []);

  useEffect(() => {
    saveCurrentProject(project);
  }, [project]);

  const activeProfile =
    profiles.find((p) => p.id === activeProfileId) || null;

  const handleSaveProfile = (profile: SavedVoiceProfile) => {
    const next = [profile, ...profiles];
    setProfiles(next);
    saveVoiceProfiles(next);
    setActiveProfileId(profile.id);
    saveActiveVoiceProfileId(profile.id);
  };

  const handleSelectProfile = (id: string) => {
    setActiveProfileId(id);
    saveActiveVoiceProfileId(id);
  };

  const handleDeleteProfile = (id: string) => {
    const next = profiles.filter((p) => p.id !== id);
    setProfiles(next);
    saveVoiceProfiles(next);
    if (activeProfileId === id) {
      const nextId = next[0]?.id || null;
      setActiveProfileId(nextId);
      saveActiveVoiceProfileId(nextId);
    }
  };

  const handleSendToVideoDirector = (payload: {
    script: string;
    audioBuffer: AudioBuffer;
    wavBlob: Blob;
    profile: SavedVoiceProfile | null;
  }) => {
    setIncomingVoice(payload);
    // Split incoming US script across scenes or create aligned scenes
    const dur = Math.max(8, Math.round(payload.audioBuffer.duration));
    const sentences =
      payload.script.match(/[^.!?]+[.!?]*/g)?.map((s) => s.trim()).filter(Boolean) || [
        payload.script,
      ];

    const sceneCount = Math.min(8, Math.max(1, Math.ceil(sentences.length / 2)));
    const perSceneSec = Math.max(4, Math.round(dur / sceneCount));
    const chunkSize = Math.ceil(sentences.length / sceneCount);

    const newScenes = Array.from({ length: sceneCount }, (_, idx) => {
      const text = sentences
        .slice(idx * chunkSize, (idx + 1) * chunkSize)
        .join(' ');
      return {
        id: `scene-voice-${Date.now()}-${idx}`,
        index: idx,
        title: `Part ${idx + 1}`,
        durationSec: perSceneSec,
        narrationText: text,
        captionText: text,
        lowerThirdLabel: `Part ${String(idx + 1).padStart(2, '0')} · US Throat-Matched`,
        visualPrompt: text.slice(0, 110),
        sceneType: (
          ['waveform-stage', 'cinematic-horizon', 'neural-particles', 'editorial-split'] as const
        )[idx % 4],
        cameraMotion: (['zoom-in', 'pan-right', 'drift', 'zoom-out'] as const)[
          idx % 4
        ],
        palette: (
          ['slate-amber', 'midnight-cyan', 'warm-editorial', 'emerald-noir'] as const
        )[idx % 4],
        transition: 'crossfade' as const,
      };
    });

    setProject((prev) => ({
      ...prev,
      targetDurationSec: dur,
      scenes: newScenes,
    }));
    setActiveTab('video');
  };

  const handleExportSaved = async (record: ExportedVideoRecord) => {
    await saveExportedVideo(record);
    const updated = await listExportedVideos();
    setExportsList(updated);
  };

  const handleDeleteExport = async (id: string) => {
    await deleteExportedVideo(id);
    const updated = await listExportedVideos();
    setExportsList(updated);
  };

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-950 text-slate-900 dark:text-slate-100 pb-24 md:pb-12">
      {/* Strict 3-Zone Top Navigation Bar */}
      <header className="sticky top-0 z-30 border-b border-slate-200 dark:border-slate-800 bg-white/90 dark:bg-slate-950/90 backdrop-blur-md">
        <div className="max-w-7xl mx-auto px-4 sm:px-6 h-16 flex items-center justify-between gap-8">
          {/* Zone 1: Single-line Brand Wordmark */}
          <a
            href="#top"
            onClick={(e) => {
              e.preventDefault();
              setActiveTab('voice');
            }}
            className="font-display text-xl font-bold tracking-tight text-slate-900 dark:text-white whitespace-nowrap shrink-0"
          >
            SwarReel
          </a>

          {/* Zone 2: Clean Single-Line Nav Links */}
          <nav className="hidden md:flex items-center gap-7 text-sm font-medium">
            <button
              type="button"
              onClick={() => setActiveTab('voice')}
              className={`whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors cursor-pointer ${
                activeTab === 'voice'
                  ? 'border-orange-600 text-slate-900 dark:text-white font-semibold'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              Voice Studio
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('video')}
              className={`whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors cursor-pointer ${
                activeTab === 'video'
                  ? 'border-orange-600 text-slate-900 dark:text-white font-semibold'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              Video Director
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('exports')}
              className={`whitespace-nowrap shrink-0 py-1 border-b-2 transition-colors cursor-pointer ${
                activeTab === 'exports'
                  ? 'border-orange-600 text-slate-900 dark:text-white font-semibold'
                  : 'border-transparent text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-slate-200'
              }`}
            >
              My Exports ({exportsList.length})
            </button>
          </nav>

          {/* Zone 3: Primary Action + Theme Toggle */}
          <div className="flex items-center gap-2.5 shrink-0">
            <PWAInstallButton variant="compact" />
            <button
              type="button"
              onClick={() => setDarkMode((d) => !d)}
              aria-label="Toggle color theme"
              className="min-h-[40px] min-w-[40px] flex items-center justify-center rounded-xl border border-slate-200 dark:border-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-800 transition-colors cursor-pointer"
            >
              {darkMode ? (
                <Sun className="w-4 h-4" />
              ) : (
                <Moon className="w-4 h-4" />
              )}
            </button>
          </div>
        </div>
      </header>

      {/* Main Workspace */}
      <main className="max-w-7xl mx-auto px-4 sm:px-6 pt-6 sm:pt-8 space-y-6">
        {/* Focused Workspace Title */}
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2">
          <div>
            <h1
              className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-slate-900 dark:text-white"
              style={{ textWrap: 'balance' }}
            >
              {activeTab === 'voice'
                ? 'Bengali, Hindi & Indian English to Your US-Accent Throat Tone'
                : activeTab === 'video'
                  ? 'Free Long-Form Video Generator & Timeline Studio'
                  : 'Offline Exports & Android Sharing Library'}
            </h1>
            <p className="text-sm text-slate-600 dark:text-slate-400 mt-1">
              {activeTab === 'voice'
                ? 'Speak naturally in your language. SwarReel adapts your speech into fluent US English and matches your measured vocal-cord pitch and throat formants.'
                : activeTab === 'video'
                  ? 'Plan multi-minute 16:9 or 9:16 videos, attach your own photos or B-roll clips, sync your US-accent throat voice, and export locally without limits.'
                  : 'Replay, download, or share your rendered videos directly on Android and desktop.'}
            </p>
          </div>
        </div>

        {activeTab === 'voice' && (
          <VoiceStudio
            profiles={profiles}
            activeProfileId={activeProfileId}
            onSelectProfile={handleSelectProfile}
            onSaveProfile={handleSaveProfile}
            onDeleteProfile={handleDeleteProfile}
            onSendToVideoDirector={handleSendToVideoDirector}
          />
        )}

        {activeTab === 'video' && (
          <VideoDirector
            activeProfile={activeProfile}
            incomingVoice={incomingVoice}
            project={project}
            onChangeProject={setProject}
            onExportSaved={handleExportSaved}
            onGoToExports={() => setActiveTab('exports')}
          />
        )}

        {activeTab === 'exports' && (
          <ExportsLibrary
            exportsList={exportsList}
            onDeleteExport={handleDeleteExport}
            onStartCreating={() => setActiveTab('video')}
          />
        )}
      </main>

      {/* Mobile Bottom Thumb-Zone Navigation (<= 15% viewport height) */}
      <nav
        aria-label="Mobile navigation"
        className="md:hidden fixed bottom-0 left-0 right-0 z-40 border-t border-slate-200 dark:border-slate-800 bg-white/95 dark:bg-slate-950/95 backdrop-blur-md pb-safe"
      >
        <div className="grid grid-cols-3 h-16">
          <button
            type="button"
            onClick={() => setActiveTab('voice')}
            className={`flex flex-col items-center justify-center gap-1 min-h-[44px] cursor-pointer ${
              activeTab === 'voice'
                ? 'text-orange-600 dark:text-orange-400 font-semibold'
                : 'text-slate-500 dark:text-slate-400'
            }`}
          >
            <Mic className="w-5 h-5" />
            <span className="text-[11px]">Voice Studio</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('video')}
            className={`flex flex-col items-center justify-center gap-1 min-h-[44px] cursor-pointer ${
              activeTab === 'video'
                ? 'text-orange-600 dark:text-orange-400 font-semibold'
                : 'text-slate-500 dark:text-slate-400'
            }`}
          >
            <Film className="w-5 h-5" />
            <span className="text-[11px]">Video Director</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveTab('exports')}
            className={`flex flex-col items-center justify-center gap-1 min-h-[44px] cursor-pointer ${
              activeTab === 'exports'
                ? 'text-orange-600 dark:text-orange-400 font-semibold'
                : 'text-slate-500 dark:text-slate-400'
            }`}
          >
            <FolderDown className="w-5 h-5" />
            <span className="text-[11px]">Exports ({exportsList.length})</span>
          </button>
        </div>
      </nav>

      <OfflineIndicator />
    </div>
  );
}

export default App;
