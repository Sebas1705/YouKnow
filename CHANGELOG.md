# Changelog
All notable changes to this repository are documented in this file.
The format follows Keep a Changelog principles and semantic versioning (tags `vX.Y.Z`).
## [Unreleased]
### Changed
- README rewritten to match the app: the four games, the daily challenge, ranking, chat, groups and news, the Firebase services it uses (Firestore, Realtime Database, Storage, Auth) and its architecture. It had no screenshots and still has none: none exist in the repository yet.
- The chat is no longer trimmed by any client: only an author can delete a message, so the app's "remove the oldest message past 100" works only for the author's own messages. See `docs/FIREBASE.md`.
- `remove-user-emails.mjs` says so when a dry run found emails and nothing was changed, and how to apply it.
### Added
- Account deletion (Settings -> "Delete account"): after a confirmation and a re-authentication (the password, or the Google account picker; Firebase refuses to delete a stale sign-in), the app removes the user from their group (the group is deleted only when no member is left), deletes their chat messages, profile photo, device-cached survey, published survey `surveys/{uid}`, `users/{uid}` profile and round history (`events`, `dailyCompletions`), and finally the Firebase Authentication account, then returns to the sign-in screen. Every step can be retried after a failure, including "data deleted but the account was not" and Firebase's "recent login required". `DeleteAccountDialog` (now with an error line and a "Delete permanently" button) is wired in and a `PasswordConfirmDialog` joins it. The Firestore rules now let the owner delete `surveys/{uid}`. Not deleted, and stated in the new `docs/account-deletion.html` and `docs/FIREBASE.md`: the uid left in the key of a group whose leader deleted the account while members remain. Unit tests cover the use case (order, each failing step, retry), the re-authentication use cases and the Settings ViewModel flow.
- `docs/account-deletion.html`, a public bilingual page on how to delete an account (in the app or by email) and what is deleted or kept; it is served from `/docs` once GitHub Pages is enabled for the repository.
- Unit tests for the domain layer (OpenTDB, question, families, word, daily challenge, message, social and user mappers; quiz, OpenTDB download, mystery number, word pass, families, daily challenge, user and settings use cases) and for the Quiz, Mystery Number, Daily Challenge, Word Pass and Families ViewModels (state transitions, scoring and error paths).
- `jacocoMergedReport` merges every module's unit-test coverage into `build/reports/jacoco/merged`, and the validate workflow posts the total line coverage in the job summary.
### Fixed
- Settings defaults are now written by a DataStore migration before the first read. They were written fire-and-forget from `SettingsPreferencesDataSource.init` on a detached `Dispatchers.IO` scope, so the first read could see uninitialised settings (0 volume, `defaultSet = false`).
- `coverageUnitTestAll` never ran any test: the per-module `jacocoTestReport` looked up `testDebugUnitTest` before Android had created it, so every report was skipped with no execution data.
- `MVIBaseViewModel.onInit()` ran inside the base constructor, before the subclass's injected dependencies were assigned; the Daily Challenge, Home and Survey ViewModels launched their first load from it on `Dispatchers.IO` and could hit a null use case (flaky `DailyChallengeViewModelTest` timeouts on CI). The hook is now posted to the main dispatcher and runs once the ViewModel is fully constructed.
### Security
- User emails are no longer stored in `users/{uid}`, which every signed-in user can read: the ranking query returned all of them. The profile now takes the email from Firebase Auth, the rules refuse new emails in that collection, and `firebase/rules-test/migrations/remove-user-emails.mjs` removes the existing ones.
- A single account could crash the app for everyone with a document of the wrong shape. The security rules now check every field of `users` and `dailyChallenges`, daily challenges can only be published by verified accounts for the current day, and any Firestore document that can't be mapped is skipped or reported as an error instead of throwing on the main thread.
- The game ViewModels (Daily Challenge, Families, Mystery Number, Quiz, Word Pass) logged the whole `UserModel`, including the email and Firebase uid; they now log only "User loaded". The chat no longer logs every message, analytics logs print the bundle key count instead of its values and no longer print user-property values, and the (disabled) FCM service no longer logs the registration token.
- Release builds strip `Log.v`/`Log.d`/`Log.i` with an R8 `-assumenosideeffects` rule (warnings and errors are kept).
- Points and credits can no longer be forged from a client. A new profile must start at 0 points and 1000 credits; points never decrease; points and credits only go up in the same batch as a round event (`users/{uid}/events/{total}`) that states exactly what was earned, carries the server time and can't be edited, and is only deleted by its owner after their profile is gone (account deletion). A round is capped at 10000 points (credits at a tenth of them), rounds must be 10 seconds apart and totals stay under 10 000 000 points and 1 000 000 credits. The app stores each round with a single batch (`FirestoreRepository.addRoundRewards`, replacing `addPointsToUser`). Rules can't make a forged score impossible, only bounded: see "What the rules cannot prevent" in `docs/FIREBASE.md`.
- The daily challenge can be completed once per player and UTC day: its points are only accepted together with a `users/{uid}/dailyCompletions/{date}` document, created once, for a published day, worth at most 100 points.
- Realtime Database: a chat message can only be deleted by its author, and the members of a group can only be rewritten by its leader or by a member joining (appended to the list, never twice) or leaving (only their own uid removed) themself. Before, any signed-in user could delete any message and rewrite any group's members.
- Auto Backup no longer copies the local database, DataStore, shared preferences (Firebase Auth session) or app files: `backup_rules.xml` and `data_extraction_rules.xml` exclude them for cloud backup and device transfer.

## [1.4.2] - 2026-10-10
### Fixed
- Firebase App Tester showed a generic icon instead of the app icon: the application now has a PNG icon, and the launcher keeps the adaptive one.

## [1.4.1] - 2026-10-07
### Changed
- Losing the connection no longer replaces the whole app with a "Connection lost" screen: a thin offline banner is shown on top and the saved questions and games keep working.

## [1.4.0] - 2026-10-07
### Added
- Profile photo upload: pick an image with the system Photo Picker and it is stored in Cloud Storage (`profile_photos/{uid}`, signed-in read, owner-only write, under 5 MB, images only), replacing the paste-a-URL dialog.
- Usability survey screen (Settings -> "Give feedback"): five pages covering the full survey model, star ratings with optional comments, published to Firestore; question labels are English-only for now.
- "Download more questions" on Home fetches fresh questions from OpenTDB into the local database.
### Fixed
- Submitting the survey with an expired session left the spinner running forever; it now gives up after 20 seconds with an error message.
- Background music kept playing or resumed while the app was in the background.
### Changed
- Updated `play-services-auth` to 22.0.0.

## [1.3.0] - 2026-09-30
### Added
- Daily Challenge: a short quiz round shared by every player on a given day, published once by whichever device asks first and read by everyone else afterwards, wired into a new card on Home.
- A streak flame in the HUD once an answer streak reaches 2 in a row, and confetti on a flawless (3-star) result.
- Haptic feedback alongside the existing win/lose sound on every answer reveal and result screen.
### Changed
- Custom mode (Quiz, Families, Mystery Number) redesigned to match the rest of the game UI: sticker-styled setup cards, pill chips for type/difficulty, and a slider with +/- steppers; question count and lives can no longer be set to 0.
- The games' sticker card/tag look moved to `:core:designsystem` and is now used on Home's info cards too, instead of being exclusive to Play.
- Win/lose sounds now also play on Word-Pass and Mystery Number rounds.
### Fixed
- Dark mode showed the light-mode game icons on Play and mode selection.
- Custom mode (and Word-Pass's letter wheel) failed outright when opentdb/Room couldn't fill the exact requested question, family or word count; it now plays with whatever was found instead of erroring on ordinary settings.
- A revealed answer's correct/wrong outcome, and the lives remaining, were conveyed by colour and icons alone, unlabelled for screen readers.

## [1.2.0] - 2026-09-26
### Changed
- The four games get a visual refresh in the app's hand-drawn style (same backgrounds, palette and fonts): sticker-like cards and buttons, a top HUD with points, progress, hearts and a countdown bar, mode cards with the game's illustration and what each mode is and pays, and a result screen with stars and stats.
- Quiz and Families show the right answer in green and a wrong one in red before moving on.
- Mystery Number shows the higher/lower hint and the guess history on screen (it was a toast), and its keypad only offers steps that fit the range.
- Word-Pass draws a real letter wheel (guessed, missed, current).
### Fixed
- Time attack in Quiz and Families counted 15 seconds for the whole game instead of per question.

## [1.1.1] - 2026-09-25
### Fixed
- The guide stopped with an "Empty words" toast: the default games data (words, questions, families) had been lost when the project moved to the repo root (the `*.json` ignore rule hid them), their names did not match the code, and they were decoded as a single object instead of a list.
- The guide came back on every launch and every setting was reset at start: the defaults were rewritten on each launch, and finishing the guide stored the wrong value.
- The game language chosen in Settings was never saved.
- Home crashed on open: the navigation and game button sounds had been replaced by resource id 0.
- Families showed "Survival" for all four modes.

## [1.1.0] - 2026-09-25
### Changed
- Aligned with the Templetry `android/modular-features` template (commit `cc60aeb`): build-logic, version catalog (Kotlin 2.3, Compose 1.11, Navigation 3 1.0), Gradle 9 wrapper, CI and docs.
- Environment profiles `Development`/`Staging`/`Production` replace the `Dev`/`Demo`/`Beta`/`Alpha`/`Pro` flavors; `QUIZ_API_URL` becomes `API_BASE_URL`.
- Navigation migrated to Navigation 3; the root graph (`AppNav`) is restored, so the app navigates again.
- Secrets move to Doppler (project `youknow`): Firebase config, Google Sign-In client id, signing and API URLs are read from the environment or `local.properties`; no `google-services.json` or `secrets.properties` in the repo.
- Release pipeline: a `vX.Y.Z` tag builds the signed Production APK, publishes a GitHub Release and uploads it to Firebase App Distribution (`release-apk.yml`), replacing the template's date-tag release flow.
- Production keeps the `es.sebas1705.youknow` application id (no `.pro` suffix).
- Firebase moves to the BoM (34.19.0) with the main artifacts; the discontinued `-ktx` ones are gone.
- Protobuf aligned on 3.25.9 (runtime, Kotlin lite and protoc) instead of forcing 3.19.4.
- The official `google-services.json` lives in Doppler (`GOOGLE_SERVICES_JSON`, refreshed by `scripts/refresh-google-services.sh`); the sync script writes it for local development and CI uses it for release builds.
- Firebase project organized: one app per variant (Staging apps added, each variant reports to its own app id), SHA certificates registered, `testers` group created. Security rules, indexes and their emulator tests are versioned under `firebase/` (`docs/FIREBASE.md`).
### Fixed
- Unit tests no longer depend on the machine locale; stale settings mapper test updated.
- Hardcoded Google Sign-In client ids removed (one belonged to another Google project).
- Compiler warnings: deprecated `MenuAnchorType`, redundant conversion and `when` branch.
- Security: Firestore and Realtime Database were open to anyone (read and write); new rules require sign-in and ownership.
- Release builds: R8 obfuscated the Firestore, Realtime Database and Gson models, so a release APK would read empty data and write obfuscated field names; the data modules now ship keep rules.
- News were always empty: Firestore stores `title_es`/`body_en`…, now mapped with `@PropertyName`.
## [2026.05.09] - 2026-05-09
### Added
- CI and security automation in repository root workflows.
- Governance, release policy, triage, KPI and 30-60-90 maintenance docs.
- Issue forms, pull request template, CODEOWNERS, and label sync workflow.
### Changed
- Detekt configuration migration and validation pipeline hardening for `YouKnow`.
