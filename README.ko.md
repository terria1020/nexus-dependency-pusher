# Dependency Pusher

`dependency-push-design-review.html`의 결론을 바탕으로 만든 air-gap 의존성 반입/배포 프로토타입입니다.

핵심 흐름은 다음과 같습니다.

```text
stage -> verify -> pack -> publish
```

`publish` 단계는 public registry에서 아무것도 다운로드하지 않습니다. 반입된 staging 디렉터리 또는 bundle 안의 `manifest.json`과 원본 아티팩트만 읽습니다.

## 빠른 시작

```bash
cd etc/dependency-pusher
```

### 1. 외부망: Stage

npm stage는 `npm ci`를 한 번 실행해 npm cache를 채운 뒤, `package-lock.json`의 integrity 값을 기준으로 원본 tarball을 수확합니다.

현재 OS에서 설치되지 않는 optional/cross-platform 패키지는 lock에는 있지만 cache에는 없을 수 있습니다. 이 경우 lock의 `resolved` tarball URL을 추가로 다운로드하고, `integrity` 검증을 통과한 파일만 staging에 포함합니다.

```bash
node bin/dependency-pusher.js stage \
  --ecosystem npm \
  --project ../../fe \
  --out ./staging/npm
```

Maven stage는 격리된 local repository에 실제 빌드를 수행한 뒤, 해당 repository를 staging 대상으로 수확합니다. 기본 실행기는 시스템 Maven(`mvn`)입니다.

```bash
node bin/dependency-pusher.js stage \
  --ecosystem maven \
  --project ../../backend-apps \
  --out ./staging/maven \
  --phase verify
```

프로젝트가 `./mvnw`로 빌드된다면 Maven Wrapper를 명시합니다. 내부망에서 실제로 실행할 빌드 명령과 closure를 맞추려면 goals도 그대로 넘깁니다.

```bash
node bin/dependency-pusher.js stage \
  --ecosystem maven \
  --project ../../backend-spark \
  --out ./staging/maven \
  --maven-command ./mvnw \
  --goals "clean package -Dmaven.test.skip=true"
```

이미 `repository/`가 만들어졌는데 `manifest.json`만 없는 경우에는 Maven 빌드를 다시 돌리지 않고 manifest와 checksum만 복구할 수 있습니다.

```bash
node bin/dependency-pusher.js stage \
  --ecosystem maven \
  --out ./staging/maven \
  --skip-build
```

### 2. Verify

```bash
node bin/dependency-pusher.js verify --staging ./staging/npm
node bin/dependency-pusher.js verify --staging ./staging/maven
```

### 3. Pack

```bash
node bin/dependency-pusher.js pack \
  --staging ./staging/npm \
  --out ./npm-bundle.tar
```

`pack`은 staging 디렉터리를 단일 tar 파일로 묶고 `<bundle>.sha256` 파일을 함께 만듭니다. tar 파일을 쓰는 동안 byte 진행률을 이벤트로 출력합니다.

### 4. 내부망: Publish

풀린 staging 디렉터리에서 publish할 수 있습니다.

```bash
NEXUS_USERNAME=admin NEXUS_PASSWORD=... \
node bin/dependency-pusher.js publish \
  --staging ./staging/npm \
  --nexus-url http://nexus:8081 \
  --repo npm-hosted
```

반입 직후 tar bundle만 있는 경우에는 bundle을 직접 지정할 수 있습니다.

```bash
NEXUS_USERNAME=admin NEXUS_PASSWORD=... \
node bin/dependency-pusher.js publish \
  --bundle ./npm-bundle.tar \
  --nexus-url http://nexus:8081 \
  --repo npm-hosted
```

`--bundle`을 사용하면 내부적으로 tar를 풀고, 그 안에서 `manifest.json`이 있는 staging root를 찾은 뒤 checksum 검증과 publish를 이어갑니다.

`publish`는 각 multipart 업로드의 byte 진행률을 이벤트로 출력합니다.

Maven도 같은 publish 명령을 사용합니다.

```bash
NEXUS_USERNAME=admin NEXUS_PASSWORD=... \
node bin/dependency-pusher.js publish \
  --staging ./staging/maven \
  --nexus-url http://nexus:8081 \
  --repo maven-hosted
```

## 로컬 UI

UI 자체는 별도 백엔드 서버가 필요 없습니다. 아래 명령 하나가 정적 UI와 SSE 실행 서버를 함께 띄웁니다.

```bash
node bin/dependency-pusher.js ui --port 4877
```

브라우저에서 엽니다.

```text
http://localhost:4877
```

작업별 전제는 다릅니다.

- `Stage npm`: 외부망에서 실행해야 하며 npm registry 접근이 필요합니다.
- `Stage maven`: 외부망에서 실행해야 하며 Maven remote repository 접근이 필요합니다. `System Maven`은 `mvn`, `Maven Wrapper`는 프로젝트 루트의 `./mvnw`를 사용합니다.
- `Verify`: staging 디렉터리 또는 bundle을 푼 결과만 있으면 됩니다. 외부 registry나 Nexus가 필요 없습니다.
- `Pack`: staging 디렉터리만 있으면 됩니다. 외부 registry나 Nexus가 필요 없습니다.
- `Publish`: 내부망 Nexus가 먼저 떠 있어야 합니다. 로컬 테스트용 Nexus는 아래처럼 실행할 수 있습니다.

```bash
../../etc/container/container-create.sh
../../etc/container/start.sh
```

기본 Nexus URL은 `http://localhost:8081` 형태로 입력하면 됩니다. repository 이름은 실제 Nexus에 만든 npm/maven hosted repository 이름과 맞춰야 합니다.

UI는 다음 순서로 실행합니다.

```text
Stage -> Verify -> Pack -> Publish
```

Publish 입력 방식은 둘 중 하나를 선택할 수 있습니다.

- `Staging directory`
- `Bundle tar`

Publish 화면에서 Nexus username/password를 직접 입력할 수 있습니다. 계정 정보는 로컬 서버에 1회성 job payload로 POST되고, child process의 `NEXUS_USERNAME`, `NEXUS_PASSWORD` 환경변수로 주입됩니다.

Maven Stage에는 `Maven runner` 선택이 있습니다.

- `System Maven`이 기본값입니다.
- `Maven Wrapper`는 프로젝트 루트에서 `./mvnw`를 실행합니다.

UI는 CLI가 출력하는 NDJSON 이벤트를 SSE로 받아 진행률만 렌더링합니다.

## 생성 파일

- `manifest.json`: staging에 포함된 아티팩트 좌표, 파일 경로, 메타데이터, 크기, SHA-256, publish 상태
- `SHA256SUMS`: staging 파일별 SHA-256 목록
- `state.json`: publish 성공 좌표 기록. 재실행 시 이미 배포된 항목을 skip하는 기준
- `*.tar`: 반입용 단일 bundle
- `*.tar.sha256`: bundle 검증용 SHA-256

## 설계 기준

- 파일별 zip은 만들지 않습니다. `.jar`, `.pom`, `.tgz` 등 원본 아티팩트를 그대로 보관합니다.
- 개별 publish와 재개는 물리적 zip이 아니라 `manifest.json`과 `state.json`으로 처리합니다.
- npm publish는 `npm pack`을 실행하지 않습니다.
- Maven publish는 manifest에 기록된 아티팩트만 업로드합니다.
- Maven Stage 기본값은 시스템 `mvn`입니다. 내부망 빌드가 Maven Wrapper를 쓴다면 `--maven-command ./mvnw`를 명시합니다.
- Nexus 계정 정보는 소스에 쓰지 않고 `NEXUS_USERNAME`, `NEXUS_PASSWORD` 환경변수, CLI 옵션, 또는 로컬 UI 입력으로 전달합니다.
