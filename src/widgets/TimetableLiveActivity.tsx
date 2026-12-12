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

export type TimetableLiveActivityProps = {
  phase: 'UPCOMING' | 'ONGOING';
  courseTitle: string;
  location?: string;
  professor?: string;
  startTimestamp: number;
  endTimestamp: number;
  /** UPCOMING 카운트다운/진행바의 시작점 (수업 시작 - 알림 리드타임) */
  countdownFromTimestamp?: number;
  durationMinutes?: number;
};

/**
 * 수업 Live Activity (잠금화면 + Dynamic Island).
 * Figma: INTIP › Live Activities › "Live Activity v2 — 횃불이" (Timetable LA / Lock Screen,
 * INTIP LA / Dynamic Island). 수치·문구·색은 그 컴포넌트를 그대로 옮긴 것이다.
 *
 * - 곧 수업: 달려가는 횃불이 + "시작까지 12:03 / 과목" · 수업 중: 노트 든 횃불이 + "과목 / 남은 시간 42:10".
 *   (Figma는 "12:03 뒤 시작"처럼 타이머가 앞이지만, 타이머 Text 폭이 카운트다운을 따라 줄지 않아 뒤 문구와
 *   사이가 벌어진다 → 문구를 앞에 두고 타이머를 줄 끝에 둔다. docs/expo-widgets.md 2-5)
 *   헤드라인 20 Bold(숫자만 상태 색), 보조 14 Medium. 일러스트는 위젯 확장 asset catalog.
 * - 남은 시간과 진행바는 Text/ProgressView(timerInterval:)로 시스템이 갱신하므로 앱이 업데이트할 필요가 없다.
 * - 서버 push-to-start로 시작된 Activity는 수업이 시작돼도 UPCOMING 그대로다(서버에 업데이트 토큰이 없고
 *   앱은 꺼져 있을 수 있다). 서버는 stale-date를 수업 시작으로 두므로, 그때 시스템이 다시 그리면 현재
 *   시각으로 "수업 중"을 판단한다.
 * - 'widget' 지시어: 위젯 확장 런타임에서 따로 실행되므로 바깥 스코프 상수/헬퍼 참조 금지.
 */
const TimetableLiveActivityLayout: LiveActivityComponent<TimetableLiveActivityProps> = (
  props: TimetableLiveActivityProps,
) => {
  'widget';

  const isUpcoming = props.phase === 'UPCOMING' && Date.now() < props.startTimestamp;
  const startDate = new Date(props.startTimestamp);
  const endDate = new Date(props.endTimestamp);
  const targetDate = isUpcoming ? startDate : endDate;

  // INTIP 팔레트(Figma 변수)
  const lockBg = isUpcoming ? '#FFFAEB' : '#EFF6FF'; // bg/warn · bg/brand
  const lockAccent = isUpcoming ? '#B58000' : '#0061FF'; // text/warn · text/brand
  const lockInk = '#191F28'; // text/primary
  const lockSub = '#6B7684'; // gray/600
  const lockTrackBase = isUpcoming ? '#FEF3C7' : '#DBEAFE'; // yellow/100 · blue/100
  const lockTrackFill = isUpcoming ? '#FBB32F' : '#0061FF'; // brand/yellow · text/brand
  const islandAccent = isUpcoming ? '#FBB32F' : '#60A5FA'; // brand/yellow · blue/400
  const islandInk = '#FFFFFF'; // gray/0
  const islandSub = '#B0B8C1'; // gray/400
  const islandTrackBase = isUpcoming ? '#FEF3C7' : '#BBD9FF'; // yellow/100 · (Figma 지정값)
  const islandTrackFill = isUpcoming ? '#FBB32F' : '#0061FF'; // brand/yellow · interactive/primary

  const art = isUpcoming ? 'TorchClassUpcoming' : 'TorchClassOngoing';
  const artW = isUpcoming ? 77 : 60; // Figma Character 폭(높이 104)

  // toLocaleTimeString은 위젯 확장의 로케일(en)을 따라 "09:00 AM"이 되므로 직접 포맷한다.
  const pad = (n: number) => (n < 10 ? `0${n}` : `${n}`);
  const endText = `${pad(endDate.getHours())}:${pad(endDate.getMinutes())}`;
  // 보조 줄: 앞부분(장소)은 잘려도 되고 뒷부분(종료 시각)은 남아야 한다 → Text를 나눠 뒷부분에 layoutPriority.
  const subLead = isUpcoming ? [props.location, props.professor].filter(Boolean).join(' · ') : props.location || '';
  const subTail = isUpcoming ? '' : `${endText} 종료`;

  // Text(timerInterval:)은 upper - max(now, lower)를 보여준다.
  const countdownLower = isUpcoming
    ? new Date(props.countdownFromTimestamp ?? props.startTimestamp - 15 * 60 * 1000)
    : startDate;
  const countdownInterval = { lower: countdownLower, upper: targetDate };
  // 타이머 Text는 내용과 무관하게 넓게 잡히므로 폭을 고정해야 한다. 폭은 렌더 시점에 한 번 정해지고, 카운트다운이
  // h:mm:ss → mm:ss → m:ss로 짧아져도 다시 재지 않는다(앱 업데이트가 없으면 다시 그려지지 않는다). 그래서
  // 타이머 뒤에 다른 글자를 붙이지 않고, 남는 폭은 보이지 않는 쪽(줄 끝 · compact 왼쪽)으로 보낸다.
  // 폭은 지금 남은 시간의 형식(앞으로 가장 긴 형식) 기준. 실측(20pt Bold, 3x): 숫자 ≈ 0.6em, 콜론 ≈ 0.3em
  // → m:ss 2.1em · mm:ss 2.7em · h:mm:ss 3.6em. 잘리면("…") 안 되므로 여유를 둔다.
  const remainingMs = targetDate.getTime() - Math.max(Date.now(), countdownLower.getTime());
  const timerEm = remainingMs >= 60 * 60 * 1000 ? 4.0 : remainingMs >= 10 * 60 * 1000 ? 3.0 : 2.4;

  const timer = (size: number, color: string, weight: 'bold' | 'semibold', align: 'leading' | 'trailing') => (
    <Text
      timerInterval={countdownInterval}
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

  const titleLine = (ink: string) => (
    <Text modifiers={[font({ size: 20, weight: 'bold' }), foregroundStyle(ink), lineLimit(1), truncationMode('tail')]}>
      {props.courseTitle}
    </Text>
  );
  // 문구 + 타이머. 타이머가 줄 끝이라 폭 여유가 오른쪽 빈칸으로만 남는다(카운트다운 내내 붙어 보인다).
  const timerLine = (ink: string, accent: string) => (
    <HStack alignment="firstTextBaseline" spacing={5}>
      <Text modifiers={[font({ size: 20, weight: 'bold' }), foregroundStyle(ink), lineLimit(1), layoutPriority(1)]}>
        {isUpcoming ? '시작까지' : '남은 시간'}
      </Text>
      {timer(20, accent, 'bold', 'leading')}
    </HStack>
  );

  // 보조 줄(14 Medium). 장소만 잘리고(…) " · 15:15 종료"는 남는다.
  const subline = (color: string) =>
    subLead || subTail ? (
      <HStack alignment="firstTextBaseline" spacing={0}>
        {subLead ? (
          <Text modifiers={[font({ size: 14, weight: 'medium' }), foregroundStyle(color), lineLimit(1), truncationMode('tail')]}>
            {subLead}
          </Text>
        ) : null}
        {subTail ? (
          <Text modifiers={[font({ size: 14, weight: 'medium' }), foregroundStyle(color), lineLimit(1), layoutPriority(1)]}>
            {subLead ? ` · ${subTail}` : subTail}
          </Text>
        ) : null}
      </HStack>
    ) : null;

  // 8pt 진행바: 팔레트 색 바탕 + 시스템이 채우는 ProgressView(기본 4pt → 2배)
  const track = (base: string, fill: string) => (
    <ZStack alignment="leading" modifiers={[frame({ height: 8 })]}>
      <Capsule modifiers={[foregroundStyle(base), frame({ height: 8 })]} />
      <ProgressView
        timerInterval={countdownInterval}
        countsDown={false}
        modifiers={[progressViewStyle('linear'), tint(fill), labelsHidden(), scaleEffect({ x: 1, y: 2 })]}
      />
    </ZStack>
  );

  // 헤드라인 2줄 + 보조 1줄 + 진행바. 진행바도 글자와 같이 횃불이 앞에서 끝난다(겹치면 바 끝이 그림에 가린다).
  const content = (ink: string, sub: string, accent: string, base: string, fill: string) => (
    <VStack alignment="leading" spacing={0}>
      <VStack alignment="leading" spacing={2}>
        {isUpcoming ? timerLine(ink, accent) : titleLine(ink)}
        {isUpcoming ? titleLine(ink) : timerLine(ink, accent)}
        {subline(sub)}
      </VStack>
      <VStack modifiers={[padding({ top: 12 })]}>{track(base, fill)}</VStack>
    </VStack>
  );

  const character = (w: number, h: number) => (
    <Image assetName={art} modifiers={[resizable(), aspectRatio({ contentMode: 'fit' }), frame({ width: w, height: h })]} />
  );

  const cap = (size: number) => <Image systemName="graduationcap.fill" size={size} color={islandAccent} />;
  // 확장형 Dynamic Island는 위쪽 카메라 띠 아래부터 그려진다. 횃불이(104)가 글 블록(≈92)보다 크면 섬이 그만큼
  // 커지면서 글이 아래로 밀리므로, 섬에서는 88로 줄여 글 블록 높이 안에 둔다.
  const islandArtH = 88;
  const islandArtW = Math.round((artW * islandArtH) / 104);

  return {
    // 잠금화면 / 알림 센터 / StandBy — 패딩 14 + 위 24. activityBackgroundTint는 iOS 26 잠금화면에서
    // 연한 색을 진한 유리 틴트로 바꿔 그리므로 쓰지 않고, 내용을 카드 폭 전체로 펼친 뒤 배경을 직접 칠한다.
    // 횃불이는 오른쪽 아래(끝 8), 발끝이 진행바 아랫선과 같은 높이.
    banner: (
      <ZStack alignment="bottomTrailing" modifiers={[background(lockBg)]}>
        <VStack
          alignment="leading"
          spacing={0}
          modifiers={[
            padding({ top: 24, leading: 14, trailing: 14 + artW + 4, bottom: 14 }),
            frame({ maxWidth: 9999, alignment: 'leading' }),
          ]}
        >
          {content(lockInk, lockSub, lockAccent, lockTrackBase, lockTrackFill)}
        </VStack>
        <VStack modifiers={[padding({ trailing: 8, bottom: 14 })]}>{character(artW, 104)}</VStack>
      </ZStack>
    ),

    // Apple Watch Smart Stack / CarPlay (iOS 18+)
    bannerSmall: (
      <HStack alignment="center" spacing={8} modifiers={[padding({ all: 10 })]}>
        <Image assetName={art} modifiers={[resizable(), aspectRatio({ contentMode: 'fit' }), frame({ height: 40 })]} />
        <VStack alignment="leading" spacing={2}>
          <Text modifiers={[font({ size: 15, weight: 'semibold' }), foregroundStyle(islandInk), lineLimit(1)]}>
            {props.courseTitle}
          </Text>
          {timer(15, islandAccent, 'semibold', 'leading')}
        </VStack>
        <Spacer />
      </HStack>
    ),

    // compact: 학사모 + 곧 수업엔 "곧 수업", 수업 중엔 남은 시간. 타이머는 오른쪽 끝에 붙인다
    // (trailing 정렬이라 폭 여유는 보이지 않는 왼쪽으로 간다).
    compactLeading: cap(15),
    compactTrailing: isUpcoming ? (
      <Text modifiers={[font({ size: 14, weight: 'semibold' }), foregroundStyle(islandAccent)]}>곧 수업</Text>
    ) : (
      timer(14, islandAccent, 'semibold', 'trailing')
    ),

    // minimal: 진행 링 + 학사모. 원형 타이머 ProgressView는 labelsHidden으로도 안쪽 라벨이 남아
    // foregroundStyle('clear')로 라벨만 지운다. minimal 영역(지름 ≈37, 위아래 여백 포함)에 31은 꽉 차서
    // 섬 가장자리에 눌려 보였다 → 26 정사각 프레임 가운데에 둔다.
    minimal: (
      <ZStack alignment="center" modifiers={[frame({ width: 26, height: 26 })]}>
        <ProgressView
          timerInterval={countdownInterval}
          countsDown={isUpcoming}
          modifiers={[progressViewStyle('circular'), tint(islandAccent), foregroundStyle('clear'), frame({ width: 26, height: 26 })]}
        />
        {cap(11)}
      </ZStack>
    ),

    // 확장형: 잠금화면과 같은 내용을 검정 배경에. 글 블록과 횃불이를 나란히 두고 세로 가운데 정렬,
    // 위 여백은 0(시스템이 카메라 띠만큼 이미 띄운다).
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

export const TimetableLiveActivity = createLiveActivity('TimetableLiveActivity', TimetableLiveActivityLayout);
