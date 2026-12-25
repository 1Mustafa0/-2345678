# Firestore Security Specification (`security_spec.md`)

## 1. Data Invariants
1. **Strict Ownership & PII Isolation**: Every user profile (`/users/{userId}` containing `email`, `displayName`, `photoURL`) is readable and writable strictly by the verified owner (`request.auth.uid == userId && request.auth.token.email_verified == true`).
2. **Scoped Subcollections**: Courses (`/users/{userId}/courses/{courseId}`) and Lectures (`/users/{userId}/lectures/{lectureId}`) belong strictly to `userId` with `ownerId == userId`.
3. **Master Gate Relational Sync**: Slide Summaries (`/users/{userId}/lectures/{lectureId}/summaries/{slideId}`) and Study Kits (`/users/{userId}/lectures/{lectureId}/studyKit/{kitId}`) can only be created, updated, read, or deleted if the parent lecture exists and belongs to `request.auth.uid`.
4. **Immutable Identity & Temporal Integrity**: `uid`, `ownerId`, and `createdAt` cannot change after creation. `createdAt` must equal `request.time` on create; `updatedAt` must equal `request.time` on create and update.
5. **Bounded Sizes & Anti-Poisoning**: Every document ID matches `^[a-zA-Z0-9_\-]+$` (<= 128 chars). Every string and array is strictly size-bounded. No unknown/shadow fields are allowed (`hasAll` + `hasOnly` on create, `affectedKeys().hasOnly(...)` on update).

## 2. The "Dirty Dozen" Attack Payloads (All Must Fail with `PERMISSION_DENIED`)
1. **Unverified email write**: Creating `/users/u1` with `request.auth.token.email_verified == false`.
2. **Cross-user PII read**: User `u2` calling `get` on `/users/u1`.
3. **Identity spoofing on create**: User `u1` creating `/users/u1/lectures/l1` with `ownerId: "u2"`.
4. **Shadow/ghost field on create**: User `u1` creating `/users/u1` with extra field `isAdmin: true`.
5. **Shadow/ghost field on update**: User `u1` updating `/users/u1` with `affectedKeys: ['preferredTheme', 'role']`.
6. **Immutable ownerId hijack**: User `u1` updating `/users/u1/courses/c1` changing `ownerId` to `"u2"`.
7. **Forged client timestamp**: User `u1` creating `/users/u1/courses/c1` with `createdAt: Timestamp(2020-01-01)`.
8. **Orphaned subcollection write**: User `u1` creating `/users/u1/lectures/nonexistent/summaries/1`.
9. **ID poisoning**: Creating `/users/u1/courses/` with a 200-char ID or `"bad/id$!"`.
10. **Value poisoning (oversized string)**: Updating lecture `title` to a 500-char string (`maxLength: 120`).
11. **Value poisoning (unbounded array)**: Creating a summary with 25 bullets (`max: 8`).
12. **Blanket list scraping**: User `u2` listing `/users/u1/lectures` without owning `u1`.
