CORE := $(wildcard Telltail/Core/*.swift)
MEDIA := Telltail/Services/ClipAnalyzer.swift
APP := $(CORE) $(wildcard Telltail/Services/*.swift) $(wildcard Telltail/Views/*.swift)
.PHONY: test check replay preview mac

test: .build/tests
	.build/tests

.build/tests: $(CORE) $(MEDIA) Tests/*.swift
	Tools/swiftc $(CORE) $(MEDIA) Tests/*.swift -o $@

check:
	plutil -lint Telltail.xcodeproj/project.pbxproj
	Tools/swiftc -typecheck $(APP) Telltail/TelltailApp.swift

.build/replay: $(CORE) $(MEDIA) Tools/Replay.swift
	Tools/swiftc $^ -o $@

replay: .build/replay
	.build/replay Local/Clips/*.mp4 > Local/report.json

.PHONY: compare-apple
.build/apple-comparison: $(CORE) $(MEDIA) Tools/AppleComparison.swift
	Tools/swiftc $^ -o $@

# Print local results in breakfast, lunch, dinner, water order. No diary writes.
compare-apple: .build/apple-comparison
	.build/apple-comparison Local/Clips/RingVideo_20261228_080105.mp4 Local/Clips/RingVideo_20261229_130019.mp4 Local/Clips/RingVideo_20261229_180241.mp4 Local/Clips/RingVideo_20261229_150119.mp4

preview: .build/preview
	.build/preview

.build/preview: $(APP) Tools/Preview.swift
	Tools/swiftc -D SNAPSHOT $^ -o $@

mac: $(APP) Telltail/TelltailApp.swift
	mkdir -p Local/Telltail.app/Contents/MacOS Local/Telltail.app/Contents/Resources
	cp Telltail/Assets.xcassets/*.imageset/*.png Telltail/Assets.xcassets/*.imageset/*.jpg Local/Telltail.app/Contents/Resources/
	Tools/swiftc $^ -o Local/Telltail.app/Contents/MacOS/Telltail
	cp Tools/MacInfo.plist Local/Telltail.app/Contents/Info.plist
	codesign --force --sign - Local/Telltail.app

.PHONY: demo web-test web-check
demo:
	node backend/server.mjs --demo

web-test:
	node --test backend/test/*.test.mjs

web-check: web-test
	Tools/swiftc Telltail/Core/Diary.swift Telltail/Core/Meals.swift Telltail/Services/DiaryAPI.swift Tools/CheckContract.swift -o .build/contract
	node contracts/sample.mjs | .build/contract

.PHONY: aws-deps aws-package aws-test aws-synth
# The Mac terminal may not have the bundled Node and pnpm on its PATH.
aws-deps aws-package aws-test aws-synth: export PATH := $(PATH):/Applications/ChatGPT.app/Contents/Resources:$(HOME)/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin:$(HOME)/.cache/codex-runtimes/codex-primary-runtime/dependencies/bin/fallback
aws-deps:
	cd infra && pnpm install --frozen-lockfile

aws-package: web-test
	node --check aws/index.mjs && node Tools/package-staging.mjs

aws-test: web-test
	node --check aws/index.mjs && cd infra && node --test test/*.test.mjs

aws-synth: aws-test
	cd infra && AWS_EC2_METADATA_DISABLED=true CDK_DISABLE_VERSION_CHECK=1 CDK_DISABLE_CLI_TELEMETRY=true node_modules/.bin/cdk synth --no-lookups --quiet
