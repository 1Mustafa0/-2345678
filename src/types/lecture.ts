export type LectureStatus = 'processing' | 'done' | 'failed';
export type LectureLanguage = 'auto' | 'ar' | 'en';
export type SegmentKind = 'extra' | 'side';
export type SectionMode = 'slides' | 'topics';
export type SlidesSourceType = 'pdf' | 'pptx' | 'ppt' | 'video';

export interface SlideEmbeddedMedia {
  filename: string;
  kind: 'video' | 'audio' | 'image';
  mimeType: string;
  originalName?: string;
}

export interface SlideExternalLink {
  url: string;
  label: string;
}

export interface PptSlideAsset {
  slide: number;
  title?: string;
  text: string;
  notes?: string;
  renderedImage?: string;
  media: SlideEmbeddedMedia[];
  externalLinks: SlideExternalLink[];
}

export interface TranscriptSegment {
  start: number;
  end: number;
  text: string;
  low?: boolean;
  pauseBefore?: number;
}

export interface AnalyzedSegment extends TranscriptSegment {
  slide: number;
  important: boolean;
  kind?: SegmentKind;
  why?: string;
  userPinned?: boolean;
}

export interface SlideSummary {
  slide: number;
  title?: string;
  takeaway?: string;
  bullets: string[];
  keyTerms?: string[];
  examTip?: string;
  sourceText?: string;
}

export interface McqQuestion {
  question: string;
  options: string[];
  correctIndex: number;
  explanation: string;
  slide: number;
}

export interface Flashcard {
  front: string;
  back: string;
  slide: number;
}

export interface StudyKit {
  quiz: McqQuestion[];
  flashcards: Flashcard[];
  generatedAt: string;
}

export interface ExtractionQuality {
  score: number;
  grade: 'excellent' | 'good' | 'fair' | 'review';
  wordsCount: number;
  wordsPerMin: number;
  summaryCoveragePct: number;
  slidesWithTextPct: number;
  englishTermsPreserved: number;
  suspiciousGaps: number;
  jumpAnomalies: number;
  retriedChunks: number;
  notes: string[];
}

export interface LectureResult {
  duration: number;
  slideCount: number;
  sectionMode?: SectionMode;
  slidesSourceType?: SlidesSourceType;
  embeddedVideoCount?: number;
  embeddedAudioCount?: number;
  hasAudio?: boolean;
  hasSlides?: boolean;
  overview?: string;
  warnings?: string[];
  slideAssets?: PptSlideAsset[];
  segments: AnalyzedSegment[];
  slideSummaries?: SlideSummary[];
  slideNotes?: Record<string, string>;
  studyKit?: StudyKit;
  quality?: ExtractionQuality;
}

export interface LectureMeta {
  id: string;
  title: string;
  course?: string;
  folderId?: string;
  sortOrder?: number;
  ownerUid?: string;
  status: LectureStatus;
  stage?: string;
  progress?: number;
  startedAt?: string;
  elapsedSec?: number;
  etaSec?: number | null;
  etaLabel?: string;
  autoTitlePending?: boolean;
  shareId?: string;
  createdAt: string;
  error?: string;
  slideCount?: number;
  sectionMode?: SectionMode;
  slidesSourceType?: SlidesSourceType;
  embeddedVideoCount?: number;
  embeddedAudioCount?: number;
  hasAudio?: boolean;
  hasAudioFile?: boolean;
  audioSource?: 'server' | 'local';
  driveAudioFileId?: string;
  driveAudioName?: string;
  driveSlidesFileId?: string;
  driveSlidesName?: string;
  hasTranscript?: boolean;
  hasSlides?: boolean;
  language?: LectureLanguage;
  demo?: boolean;
  importantCount?: number;
  hasSummaries?: boolean;
  hasStudyKit?: boolean;
  canRetry?: boolean;
  mediaToken?: string;
  mediaTokenExp?: number;
  fromCloud?: boolean;
}

export interface SharedLecturePayload {
  shareId: string;
  title: string;
  course: string;
  sectionMode: SectionMode;
  slidesSourceType?: SlidesSourceType;
  slideCount: number;
  duration: number;
  hasAudio: boolean;
  hasSlides: boolean;
  hasAudioFile?: boolean;
  hasSlidesFile?: boolean;
  audioUrl?: string;
  slidesUrl?: string;
  embeddedVideoCount?: number;
  embeddedAudioCount?: number;
  importantCount: number;
  overview?: string;
  slideSummaries: SlideSummary[];
  segments: AnalyzedSegment[];
  slideAssets?: PptSlideAsset[];
  slideNotes?: Record<string, string>;
  studyKit?: StudyKit;
  quality?: ExtractionQuality;
  createdAt: string;
  updatedAt?: string;
}

export interface LectureDetail extends LectureMeta {
  result?: LectureResult;
}

export interface AppConfig {
  requiresCode: boolean;
  mock: boolean;
  cloudAuth?: boolean;
}

export interface SearchHit {
  lectureId: string;
  lectureTitle: string;
  course: string;
  source: 'title' | 'summary' | 'transcript';
  slide?: number;
  sectionMode?: SectionMode;
  start?: number;
  text: string;
  important?: boolean;
}

export interface CourseFolder {
  id: string;
  name: string;
  createdAt?: string;
}

