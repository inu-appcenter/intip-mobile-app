import { Capsule, HStack, Image, ProgressView, Spacer, Text, VStack, ZStack } from '@expo/ui/swift-ui';
import {
  background,
  aspectRatio,
  font,
  foregroundStyle,
  frame,
  labelsHidden,
  layoutPriority,
  lineLimit,
  minimumScaleFactor,
  monospacedDigit,
  multilineTextAlignment,
  padding,
  progressViewStyle,
  resizable,
  scaleEffect,
  tint,
  truncationMode,
} from '@expo/ui/swift-ui/modifiers';
import { createLiveActivity, type LiveActivityComponent } from 'expo-widgets';

export type LibrarySeatTimeLiveActivityProps = {
  /** IN_USE: 이용 중(남은 시간이 짧으면 "곧 종료"로 그린다) · ENDED: 이용 종료 */
  phase: 'IN_USE' | 'ENDED';
  /** 헤드라인 첫 줄. 예: "제1열람실 112번" */
  headline: string;
  /** 이용 시작(진행바 기준점), ms */
  startTimestamp: number;
  /** 이용 종료(반납 예정) 시각, ms */
  endTimestamp: number;
  /** 이 시간(분) 이하로 남으면 "곧 종료" 색·문구. 기본 30 */
  endingSoonMinutes?: number;
  /** 좌석 이용 중 도서관/학교를 벗어났을 때 (지오펜스 이탈 상태) */
  awayFrom?: 'LIBRARY' | 'CAMPUS';
};

/**
 * 도서관 좌석 남은 사용시간 Live Activity (잠금화면 + Dynamic Island).
 * Figma: INTIP › Live Activities › "Live Activity v2 — 횃불이" › Library Seat Time LA
 * (Lock Screen 8215:7204 / Dynamic Island 8215:7244). 레이아웃은 수업 LA "수업 중"과 같고 일러스트도
 * 같은 TorchClassOngoing을 쓴다.
 *
 * - 이용 중(파랑): "제1열람실 112번 / 남은 시간 2:14:30 / 18:00까지 이용" + 진행바
 * - 곧 종료(노랑, 30분 이하): "… / 남은 시간 24:10 / 연장하려면 눌러서 열기"
 * - 이용 종료(회색): "… / 이용 시간이 끝났어요"
 * - 도서관/학교 밖(이용 중): "… / 도서관 밖이에요 · 다 쓰면 반납해 주세요" 또는 "학교 밖이에요 · 반납을 잊지 마세요"
 *
 * 앱은 iOS 백그라운드에서 깨어 있지 않으므로 "곧 종료" 전환은 staleDate(종료 30분 전)에 맡긴다. 시스템이
 * stale이 될 때 다시 그리고, 그때의 Date.now()로 단계를 정한다(environment.isStale도 같은 신호).
 * 'widget' 지시어: 위젯 확장 런타임에서 따로 실행되므로 바깥 스코프 상수/헬퍼 참조 금지.
 */
const LibrarySeatTimeLiveActivityLayout: LiveActivityComponent<LibrarySeatTimeLiveActivityProps> = (
  props: LibrarySeatTimeLiveActivityProps,
  environment,
) => {
  'widget';

  const now = Date.now();
  const soonMs = (props.endingSoonMinutes ?? 30) * 60 * 1000;
  const isEnded = props.phase === 'ENDED' || now >= props.endTimestamp;
  const isSoon = !isEnded && (environment?.isStale === true || props.endTimestamp - now <= soonMs);

  // INTIP 팔레트(Figma 변수)
  const lockBg = isEnded ? '#F1F3F5' : isSoon ? '#FFFAEB' : '#EFF6FF'; // bg/muted · bg/warn · bg/brand
  const lockAccent = isSoon ? '#B58000' : '#0061FF'; // text/warn · text/brand
  const lockInk = '#191F28'; // text/primary
  const lockSub = '#6B7684'; // gray/600
  const lockTrackBase = isSoon ? '#FEF3C7' : '#DBEAFE'; // yellow/100 · blue/100
  const lockTrackFill = isSoon ? '#FBB32F' : '#0061FF'; // brand/yellow · text/brand
  const islandAccent = isEnded ? '#8B95A1' : isSoon ? '#FBB32F' : '#60A5FA'; // gray/500 · brand/yellow · blue/400
  const islandInk = '#FFFFFF'; // gray/0
  const islandSub = '#B0B8C1'; // gray/400
  const islandTrackBase = isSoon ? '#FEF3C7' : '#BBD9FF'; // yellow/100 · (Figma 지정값)
  const islandTrackFill = isSoon ? '#FBB32F' : '#0061FF'; // brand/yellow · interactive/primary

  const art = 'TorchClassOngoing';
  const artW = 60; // Figma Character 60 x 104

  const startDate = new Date(Math.min(props.startTimestamp, props.endTimestamp - 60 * 1000));
  const endDate = new Date(props.endTimestamp);
  const interval = { lower: startDate, upper: endDate };

  // toLocaleTimeString은 위젯 확장 로케일(en)을 따르므로 직접 포맷한다.
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  const endText = `${pad(endDate.getHours())}:${pad(endDate.getMinutes())}`;
  const subText = isEnded
    ? ''
    : props.awayFrom === 'CAMPUS'
      ? '학교 밖이에요 · 반납을 잊지 마세요'
      : props.awayFrom === 'LIBRARY'
        ? '도서관 밖이에요 · 다 쓰면 반납해 주세요'
        : isSoon
          ? '연장하려면 눌러서 열기'
          : `${endText}까지 이용`;

  // 타이머 폭: 렌더 시점 형식(앞으로 가장 긴 형식) 기준으로 고정, 타이머는 줄 끝에 둔다(docs/expo-widgets.md 2-5).
  const remainingMs = props.endTimestamp - now;
  const timerEm = remainingMs >= 60 * 60 * 1000 ? 4.0 : remainingMs >= 10 * 60 * 1000 ? 3.0 : 2.4;
  const timer = (size: number, color: string, weight: 'bold' | 'semibold', align: 'leading' | 'trailing') => (
    <Text
      timerInterval={interval}
      modifiers={[
        font({ size, weight }),
        monospacedDigit(),
        foregroundStyle(color),
        lineLimit(1),
        multilineTextAlignment(align),
        frame({ width: Math.ceil(size * timerEm), alignment: align }),
      ]}
    />
  );

  const headlineLine = (ink: string) => (
    <Text
      modifiers={[
        font({ size: 20, weight: 'bold' }),
        foregroundStyle(ink),
        lineLimit(1),
        minimumScaleFactor(0.8),
        truncationMode('tail'),
      ]}
    >
      {props.headline}
    </Text>
  );
  const secondLine = (ink: string, accent: string) =>
    isEnded ? (
      <Text modifiers={[font({ size: 20, weight: 'bold' }), foregroundStyle(ink), lineLimit(1), minimumScaleFactor(0.8)]}>
        이용 시간이 끝났어요
      </Text>
    ) : (
      <HStack alignment="firstTextBaseline" spacing={5}>
        <Text modifiers={[font({ size: 20, weight: 'bold' }), foregroundStyle(ink), lineLimit(1), layoutPriority(1)]}>
          남은 시간
        </Text>
        {timer(20, accent, 'bold', 'leading')}
      </HStack>
    );
  const subline = (color: string) =>
    subText ? (
      <Text modifiers={[font({ size: 14, weight: 'medium' }), foregroundStyle(color), lineLimit(1)]}>{subText}</Text>
    ) : null;

  // 8pt 진행바: 팔레트 색 바탕 + 시스템이 채우는 ProgressView(기본 4pt → 2배)
  const track = (base: string, fill: string) => (
    <ZStack alignment="leading" modifiers={[frame({ height: 8 })]}>
      <Capsule modifiers={[foregroundStyle(base), frame({ height: 8 })]} />
      <ProgressView
        timerInterval={interval}
        countsDown={false}
        modifiers={[progressViewStyle('linear'), tint(fill), labelsHidden(), scaleEffect({ x: 1, y: 2 })]}
      />
    </ZStack>
  );

  const content = (ink: string, sub: string, accent: string, base: string, fill: string) => (
    <VStack alignment="leading" spacing={0}>
      <VStack alignment="leading" spacing={2}>
        {headlineLine(ink)}
        {secondLine(ink, accent)}
        {subline(sub)}
      </VStack>
      {isEnded ? null : <VStack modifiers={[padding({ top: 12 })]}>{track(base, fill)}</VStack>}
    </VStack>
  );

  const character = (w: number, h: number) => (
    <Image assetName={art} modifiers={[resizable(), aspectRatio({ contentMode: 'fit' }), frame({ width: w, height: h })]} />
  );
  const chair = (size: number) => <Image systemName="chair.fill" size={size} color={islandAccent} />;
  const islandArtH = 88;
  const islandArtW = Math.round((artW * islandArtH) / 104);

  return {
    // 잠금화면: 수업 LA와 같은 구성(패딩 14 + 위 24, 횃불이 오른쪽 아래, 진행바는 횃불이 앞에서 끝).
    banner: (
      <ZStack alignment="bottomTrailing" modifiers={[background(lockBg)]}>
        <VStack
          alignment="leading"
          spacing={0}
          modifiers={[
            padding({ top: isEnded ? 14 : 24, leading: 14, trailing: 14 + artW + 4, bottom: 14 }),
            frame({ maxWidth: 9999, alignment: 'leading' }),
          ]}
        >
          {content(lockInk, lockSub, lockAccent, lockTrackBase, lockTrackFill)}
        </VStack>
        <VStack modifiers={[padding({ trailing: 8, bottom: isEnded ? 1 : 14 })]}>{character(artW, 104)}</VStack>
      </ZStack>
    ),

    bannerSmall: (
      <HStack alignment="center" spacing={8} modifiers={[padding({ all: 10 })]}>
        <Image assetName={art} modifiers={[resizable(), aspectRatio({ contentMode: 'fit' }), frame({ height: 40 })]} />
        <VStack alignment="leading" spacing={2}>
          <Text modifiers={[font({ size: 15, weight: 'semibold' }), foregroundStyle(islandInk), lineLimit(1)]}>
            {props.headline}
          </Text>
          {isEnded ? (
            <Text modifiers={[font({ size: 15, weight: 'semibold' }), foregroundStyle(islandSub)]}>이용 종료</Text>
          ) : (
            timer(15, islandAccent, 'semibold', 'leading')
          )}
        </VStack>
        <Spacer />
      </HStack>
    ),

    // compact: 의자 + 남은 시간(오른쪽 끝에 붙임)
    compactLeading: chair(15),
    compactTrailing: isEnded ? (
      <Text modifiers={[font({ size: 14, weight: 'semibold' }), foregroundStyle(islandAccent)]}>종료</Text>
    ) : (
      timer(14, islandAccent, 'semibold', 'trailing')
    ),

    // minimal: 남은 시간 링 + 의자 (26 정사각, 수업 LA와 같음)
    minimal: (
      <ZStack alignment="center" modifiers={[frame({ width: 26, height: 26 })]}>
        {isEnded ? null : (
          <ProgressView
            timerInterval={interval}
            countsDown
            modifiers={[progressViewStyle('circular'), tint(islandAccent), foregroundStyle('clear'), frame({ width: 26, height: 26 })]}
          />
        )}
        {chair(11)}
      </ZStack>
    ),

    expandedBottom: (
      <HStack alignment="center" spacing={8} modifiers={[padding({ top: 0, leading: 6, trailing: 8, bottom: 4 })]}>
        <VStack alignment="leading" spacing={0} modifiers={[frame({ maxWidth: 9999, alignment: 'leading' })]}>
          {content(islandInk, islandSub, islandAccent, islandTrackBase, islandTrackFill)}
        </VStack>
        {character(islandArtW, islandArtH)}
      </HStack>
    ),
  };
};

export const LibrarySeatTimeLiveActivity = createLiveActivity(
  'LibrarySeatTimeLiveActivity',
  LibrarySeatTimeLiveActivityLayout,
);
