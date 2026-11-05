// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { QuizAudienceView } from '../../src/components/quiz/QuizAudienceView';
import { QuizResultsController } from '../../src/components/quiz/QuizResultsView';
import { makeEmptyAudienceAnswer } from '../../src/types/quiz';
import type { QuizData } from '../../src/types/presentation';
import { useAudienceAnswers } from '../../src/hooks/useQuizAnswers';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); localStorage.clear(); sessionStorage.clear(); });

vi.mock('../../src/utils/metadataCache', () => ({
  getMetadata: () => Promise.resolve(null),
  resolveBookName: () => '',
}));

const quizData: QuizData = {
  question: 'Resultados',
  options: [],
  timerSeconds: 30,
  randomize: false,
  multiSelect: false,
  isResultsSlide: true,
  resultProfiles: [
    { rank: 1, title: 'Resultado', description: '', giftText: '' },
  ],
};

const baseProps = {
  slide: { id: 'results' },
  quizData,
  subslides: [{ kind: 'results' as const, label: 'Resultados' }],
  currentSubslideIndex: 0,
  timerState: {
    status: 'completed' as const,
    timerStartedAt: null,
    timerDurationMs: 30_000,
    pausedRemainingMs: null,
  },
  answer: makeEmptyAudienceAnswer('results'),
  onSelectRadio: vi.fn(),
  onToggleCheckbox: vi.fn(),
  onSetCitaField: vi.fn(),
  onSubmit: vi.fn(),
  onClear: vi.fn(),
  onBonusClaim: vi.fn(),
  allScores: {
    q1: {
      slideId: 'q1', optionCentipunts: 50, citaCentipunts: 0,
      bonusCentipunts: 0, totalCentipunts: 50,
    },
  },
  resultSlideIds: ['q1'],
  maxBaseCentipunts: 50,
};

describe('QuizAudienceView result score requests', () => {
  it('resends the score when Control recalculates the same question cut again', async () => {
    const onSendFinalScore = vi.fn();
    const { rerender } = render(
      <QuizAudienceView {...baseProps} scoreRequestId={1} onSendFinalScore={onSendFinalScore} />,
    );

    await waitFor(() => expect(onSendFinalScore).toHaveBeenCalledTimes(1));
    expect(onSendFinalScore).toHaveBeenLastCalledWith(1, 1);

    rerender(
      <QuizAudienceView {...baseProps} scoreRequestId={2} onSendFinalScore={onSendFinalScore} />,
    );

    await waitFor(() => expect(onSendFinalScore).toHaveBeenCalledTimes(2));
    expect(onSendFinalScore).toHaveBeenLastCalledWith(1, 2);
  });

  it('shows the concise Recalcular button and invokes it', () => {
    const onRecalculateResults = vi.fn();
    render(
      <QuizResultsController
        profiles={quizData.resultProfiles ?? []}
        rangeStats={[]}
        totalSessions={1}
        maxBaseCentipunts={50}
        registeredQuestionCount={1}
        onRecalculateResults={onRecalculateResults}
      />,
    );

    const button = screen.getByRole('button', { name: 'Recalcular' });
    expect(screen.queryByText(/Recalcular con/)).toBeNull();
    fireEvent.click(button);
    expect(onRecalculateResults).toHaveBeenCalledTimes(1);
  });
});

describe('question deadline citation aggregates', () => {
  it.each([
    { status: 'expired' as const, book: 'Jue', correct: true },
    { status: 'completed' as const, book: 'Jue', correct: true },
    { status: 'expired' as const, book: 'Gen', correct: false },
  ])('counts the reference at $status before revealing the answer (book=$book)', async ({ status, book, correct }) => {
    vi.stubGlobal('BroadcastChannel', class { addEventListener() {} removeEventListener() {} postMessage() {} });
    vi.stubGlobal('EventSource', class { close() {} });
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: true, json: async () => ({}) })));
    const question: QuizData = {
      question: 'Pregunta', options: [{ id: 'A', text: 'Correcta', isCorrect: true }],
      timerSeconds: 30, multiSelect: false, randomize: false, citaRef: 'Jue 1:7',
    };
    let answers!: ReturnType<typeof useAudienceAnswers>;
    function Question({ expired = false, reveal = false }) {
      answers = useAudienceAnswers('presentation-1');
      return <QuizAudienceView {...baseProps} slide={{ id: 'q1' }} quizData={question}
        subslides={[{ kind: reveal ? 'respuesta' : 'pregunta', label: 'Pregunta' }]}
        timerState={{ ...baseProps.timerState, status: expired ? status : 'running', timerStartedAt: Date.now() }}
        answer={answers.getAnswer('q1')} savedScore={answers.getScores().q1}
        onSubmit={() => answers.submitAll('q1')} onSaveScore={score => answers.saveScore('q1', score)} />;
    }
    const view = render(<Question />);
    act(() => {
      answers.selectRadioOption('q1', 'A');
      answers.setCitaField('q1', { citaBook: book, citaChapter: '1', citaVerseStart: '7' });
    });
    expect(answers.getScores().q1).toBeUndefined();
    view.rerender(<Question expired />);
    const contributions = () => vi.mocked(fetch).mock.calls
      .filter(([url]) => url === '/api/quiz-answer')
      .map(([, init]) => JSON.parse(String(init?.body)));
    await waitFor(() => expect(contributions()).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'QUIZ_ANSWER_AGGREGATE', slideId: 'q1', selectedOptionIds: ['A'] }),
      expect.objectContaining({ type: 'QUIZ_QUESTION_RESULT_AGGREGATE', slideId: 'q1', isCitaCorrect: correct }),
    ])));
    expect(answers.getAnswer('q1').submitted).toBe(true);
    expect(answers.getScores().q1.citaCentipunts).toBe(correct ? 50 : 0);
    expect(answers.getScores().q1.totalCentipunts).toBe(correct ? 100 : 50);
    view.rerender(<Question expired reveal />);
    expect(contributions().filter(message => message.type === 'QUIZ_QUESTION_RESULT_AGGREGATE')).toHaveLength(1);
  });
});
