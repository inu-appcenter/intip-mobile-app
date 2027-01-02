# 공간관리시스템(fm.inu.ac.kr) 사이트 지도

2026-12-26에 학생 계정으로 확인. 경로는 모두 `https://fm.inu.ac.kr/icu/` 아래이고 UTF-8 HTML이다.
구현은 `src/agent/space*.ts`. 허용하는 요청은 `spaceRequest.ts`에 모여 있다.

## 세션

포털 메인의 "공간관리시스템" 링크가 숨은 폼 `mobile_post`를 `/quni/index_com.jsp`로 제출해야 세션이 생긴다.
쿼리에 계정 값이 실리므로 URL을 조립하거나 로그에 남기지 않는다.
세션이 없으면 HTTP 200 본문에 `java.lang.NullPointerException`이 온다. 없는 예약번호의 상세 페이지도 같다.

## 사용하는 페이지 (GET)

| 페이지 | 파라미터 | 데이터 위치 |
|---|---|---|
| `reserve_map_so.jsp` | `building` = 호관 번호(`07`). 내부 코드(`107`)를 넣으면 빈 결과 | `.room-card` |
| `reserve_map_mi.jsp`, `reserve_map_je.jsp` | 없음. 캠퍼스 전체가 온다 | `.room-card` |
| `reserve_map_status_month.jsp` | `bl_id, fl_id, rm_id, date`(그 달의 1일) | `const events = [JSON]` |
| `reserve_map_popup.jsp` | `bl_id, fl_id, rm_id, date` | 스크립트 변수. `date`가 속한 일~토를 포함한다 |
| `reserve_cancel_my.jsp` | 없음 | `mydata[n] = {…}` |
| `reserve_map_my_reserve.jsp` | `auto_number` | 이름표 칸 다음 칸. **EUC-KR** |
| `reserve_map_privacy_agree.jsp` | 없음 | 동의 안내문. 동의 여부는 `reserve_map.jsp`의 "개인정보동의완료" 문구로 안다 |

- 공간 목록의 "이용시간"은 학기 기준이다. 방학 허용시간은 `reserve_map_popup.jsp`에만 있다.
- 빈 시간은 서버가 주지 않고 `reserve_map_popup.jsp`의 `renderCalendar`가 계산한다. 이 함수가 바뀌면 `spaceAvailability.ts`도 바꿔야 한다.
- 제물포캠퍼스는 확인 당시 예약 가능한 공간이 없었다.

## 쓰기 (POST)

| 페이지 | 내용 |
|---|---|
| `reserve_map_popup_check.jsp` | 신청. 예약 창의 `#reserveForm`(56개 항목)을 multipart로 보낸다. 사용자가 채우는 칸은 `date21, time_start, time_end, use_number, subject, content` |
| `rm_update_secure.jsp` | 취소 1단계. `max_number`=예약번호, `cancel_text`=고정 문구. 포털 ID를 묻는 화면만 준다 |
| `rm_update_secure_com.jsp` | 취소 2단계. 위 두 값에 `id_check`=학번을 더한다. 여기서 실제로 취소된다 |
| `reserve_map_privacy_agree_com.jsp` | 학기별 개인정보 동의. `agree=Y` |

- 신청과 취소는 2026-12-26에 27호관 102A로 실제 전송해 확인했다. 신청 직후 상태는 `신청중`이다. 동의까지 포함해 iOS 시뮬레이터의 앱에서도 확인했다. Android는 확인하지 않았다.
- 사이트의 신청·취소 완료 화면은 숨은 iframe(`rm_reserve_sms.jsp`)을 연다. 이름으로 보아 문자 알림용이며, 앱은 열지 않는다.
- 성공 여부는 응답이 아니라 내 예약 목록과 동의 상태를 다시 읽어 판정한다.
- 동의 전에는 `reserve_map_popup.jsp`가 양식 없이 `alert("개인정보 처리 동의 후 이용 가능합니다.")`만 준다. 신청과 빈 시간 조회가 모두 막힌다. 앱은 이때 동의를 제출하고 하던 작업을 이어서 한다. **앱은 확인창을 띄우지 않는다.** 개인정보 동의와 신청·취소 확인은 웹 UI가 먼저 받아야 한다.
- 최소 인원 비율과 최대 시간은 방마다 다르다. 예비승인 담당자가 필요한 방은 앱에서 신청할 수 없다.

## 쓰지 않는 페이지

| 페이지 | 이유 |
|---|---|
| `rm_reserve_time_all_1.jsp`, `rm_reserve_time_all_day.jsp` | 전체 예약현황. 방별 월간 현황과 겹치고 다른 신청자의 이름이 나온다 |
| `my_reserve.jsp` | 상세의 출력용 화면. 내용이 같다 |
| `user_search.jsp`, `rm_reserve_pop.jsp` | 예비승인 담당자 검색 |
| `reserve_map_status_week.jsp` | 월간 현황과 같은 정보 |
| `reserve_map_classtime*.jsp` | 강의실 활용률 통계 |
| `reserve_map_onepoint.jsp` | 일괄등록. 학생 계정에는 버튼이 없고 페이지에도 양식이 없다 |
| `reserve_map_privacy_cancel.jsp` | 동의 철회. 여는 것만으로 철회될 수 있어 확인하지 못했다 |
| `reserve_approve_commit.jsp`, `reserve_manager_commit.jsp`, `rm_reserve_update.jsp` | 승인자용 처리 |
