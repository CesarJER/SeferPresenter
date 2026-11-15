// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AudienceLiveAudioPanel } from '../src/features/liveAudio/components/audience/AudienceLiveAudioPanel';
import { LiveAudioParticipantRow, type LiveAudioParticipant } from '../src/features/liveAudio/components/control/LiveAudioParticipantRow';
import { LiveAudioControlPanel } from '../src/features/liveAudio/components/control/LiveAudioControlPanel';

afterEach(cleanup);

const participant = (overrides: Partial<LiveAudioParticipant> = {}): LiveAudioParticipant => ({
  participantId: 'participant-1',
  alias: 'Participante',
  speakerState: 'GRANTED',
  isMuted: true,
  isMicrophoneActive: false,
  microphoneTrackState: 'off',
  liveAudioConnectionState: 'connected',
  isActiveAudience: true,
  isKicked: false,
  ...overrides,
});

describe('Live Audio microphone state UI', () => {
  it('offers reconnection with a red disconnected badge before allowing a Control grant', () => {
    const onGrant = vi.fn();
    const onReconnect = vi.fn();
    const view = render(<LiveAudioParticipantRow participant={participant({ speakerState: 'LISTENER', liveAudioConnectionState: 'reconnectFailed' })} isControlAuthorized onGrant={onGrant} onReconnect={onReconnect} />);
    expect(screen.queryByRole('button', { name: 'Permitir' })).toBeNull();
    const badge = screen.getByTitle('Desconectado');
    expect(badge.className).toContain('bg-red');
    expect(badge.querySelector('svg')?.getAttribute('class')).toContain('wifi-off');
    const button = screen.getByRole('button', { name: 'Reconectar audio' }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect(onReconnect).toHaveBeenCalledExactlyOnceWith('participant-1');
    expect(onGrant).not.toHaveBeenCalled();
    view.rerender(<LiveAudioParticipantRow participant={participant({ speakerState: 'LISTENER', liveAudioConnectionState: 'connected' })} isControlAuthorized onGrant={onGrant} onReconnect={onReconnect} />);
    expect(screen.queryByRole('button', { name: 'Reconectar audio' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Permitir' }));
    expect(onGrant).toHaveBeenCalledExactlyOnceWith('participant-1');
  });

  it('disables remote retries while connecting or unauthorized and keeps a granted offline speaker red', () => {
    const onReconnect = vi.fn();
    const view = render(<LiveAudioParticipantRow participant={participant({ liveAudioConnectionState: 'connecting' })} isControlAuthorized onReconnect={onReconnect} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reconectando...' }));
    expect(onReconnect).not.toHaveBeenCalled();
    view.rerender(<LiveAudioParticipantRow participant={participant({ liveAudioConnectionState: 'disconnected' })} isControlAuthorized={false} onReconnect={onReconnect} />);
    expect(screen.getByTitle('Desconectado').className).toContain('bg-red');
    fireEvent.click(screen.getByRole('button', { name: 'Reconectar audio' }));
    expect(onReconnect).not.toHaveBeenCalled();
  });

  it('shows failed audio on a voice selector even when stale microphone telemetry says publishing', () => {
    render(<LiveAudioParticipantRow participant={participant({ liveAudioConnectionState: 'reconnectFailed', microphoneTrackState: 'publishing' })}
      isControlAuthorized onSelectVoice={vi.fn()} voiceSelected />);
    const button = screen.getByRole('button', { name: 'Comandos de voz: Participante' });
    expect(button.className).toContain('bg-red');
    expect(button.querySelector('svg')?.getAttribute('class')).toContain('wifi-off');
  });
  it.each([
    ['permission granted without a track', participant(), 'Micrófono apagado'],
    ['publishing', participant({ microphoneTrackState: 'publishing' }), 'Publicando micrófono'],
    ['published', participant({ microphoneTrackState: 'published', isMicrophoneActive: true, isMuted: false }), 'Micrófono publicado'],
    ['error', participant({ microphoneTrackState: 'error' }), 'Error al publicar el micrófono'],
  ])('shows %s distinctly in Control', (_label, value, title) => {
    const { unmount } = render(<LiveAudioParticipantRow participant={value} isControlAuthorized />);
    expect(screen.getByTitle(title)).toBeTruthy();
    unmount();
  });

  it('shows orange while Audience publishes and red with an explicit retry after failure', () => {
    const props = {
      state: 'connected' as const,
      isActive: true,
      isMicrophoneActive: false,
      microphoneTrackState: 'publishing' as const,
      hasAudioStarted: true,
      isPendingWord: false,
      isWordGranted: true,
      isParticipationBlocked: false,
      volume: 1,
      onVolumeChange: vi.fn(), onStartAudio: vi.fn(), onRetryAudio: vi.fn(), onJoinActive: vi.fn(),
      onLeaveActive: vi.fn(), onRequestWord: vi.fn(), onCancelRequest: vi.fn(), onToggleMicrophone: vi.fn(),
      onOpenMessage: vi.fn(), isAliasVisibleToOthers: false, onAliasVisibilityChange: vi.fn(),
      canViewActiveParticipants: false, visibleParticipants: [], externalBroadcastState: 'off' as const,
      variant: 'inline' as const,
    };
    const view = render(<AudienceLiveAudioPanel {...props} />);
    expect(screen.getByTitle('Activando micrófono').className).toContain('bg-orange-600');

    view.rerender(<AudienceLiveAudioPanel {...props} microphoneTrackState="error" />);
    expect(screen.getByRole('alert').textContent).toContain('Pulsa de nuevo para reintentar');
    expect(screen.getByTitle('Error de micrófono; pulsar para reintentar').className).toContain('bg-red-700');
  });

  it('shows moderation failures visibly in Control', () => {
    render(<LiveAudioControlPanel
      totalAudience={1} activeUsers={1} isModeratorMuted onStartListening={vi.fn()}
      onToggleModeratorMic={vi.fn()} listenVolume={100} onListenVolumeChange={vi.fn()}
      microphoneVolume={100} onMicrophoneVolumeChange={vi.fn()} participants={[]}
      isControlAuthorized onMuteAll={vi.fn()} onGrantAllQueue={vi.fn()} onGrant={vi.fn()}
      onRevoke={vi.fn()} onMute={vi.fn()} onKick={vi.fn()} onRescue={vi.fn()}
      pendingWordCount={0} externalBroadcastState="off" onExternalBroadcastStateChange={vi.fn()}
      moderationError="LiveKit rechazó la actualización"
    />);

    expect(screen.getByText(/LiveKit rechazó la actualización/).textContent).toContain('LiveKit rechazó la actualización');
    const volumeButton = screen.getByRole('button', { name: 'Regular volumen de salida de tu micro' });
    expect(volumeButton.getAttribute('aria-expanded')).toBe('false');
    fireEvent.click(volumeButton);
    expect(volumeButton.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByRole('slider', { name: 'Volumen de salida de tu micro' })).toBeTruthy();
  });
});
