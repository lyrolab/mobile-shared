# frozen_string_literal: true

require "json"
require "shellwords"

# Product-agnostic Fastlane helpers bundled with @lyrolab/mobile-shared.
# Zero expo.dev / EAS cloud dependencies: drives local Xcode/Gradle builds,
# Fastlane match / local Android keystores, store build-number lookups,
# and direct zero-queue uploads via pilot / xcrun altool / supply.
module MobileShared
  DEFAULT_ANDROID_TRACKS = %w[internal alpha beta production].freeze
  DEFAULT_CONFIG_FILENAME = "mobile-release.config.json"

  module_function

  def load_release_config(config_path = nil)
    resolved = config_path || ENV.fetch("MOBILE_RELEASE_CONFIG", DEFAULT_CONFIG_FILENAME)
    unless File.exist?(resolved)
      raise "Mobile release config not found at #{resolved}. Set MOBILE_RELEASE_CONFIG or create #{DEFAULT_CONFIG_FILENAME}."
    end

    JSON.parse(File.read(resolved))
  end

  def channel_config(config, channel)
    channels = config.fetch("channels") do
      raise "mobile-release config is missing a 'channels' object."
    end
    entry = channels[channel]
    unless entry
      raise "Unknown release channel '#{channel}'. Available channels: #{channels.keys.join(', ')}."
    end

    entry
  end

  def require_env!(name)
    value = ENV[name]
    raise "Missing required environment variable: #{name}" if value.nil? || value.strip.empty?

    value
  end

  def load_asc_api_key(fastlane)
    key_id = require_env!("ASC_KEY_ID")
    issuer_id = require_env!("ASC_ISSUER_ID")
    key_path = ENV["ASC_KEY_PATH"]
    key_content = ENV["ASC_KEY_CONTENT"]

    if key_path && !key_path.strip.empty?
      raise "ASC_KEY_PATH file does not exist: #{key_path}" unless File.exist?(key_path)

      fastlane.app_store_connect_api_key(
        key_id: key_id,
        issuer_id: issuer_id,
        key_filepath: key_path
      )
    elsif key_content && !key_content.strip.empty?
      is_base64 = !key_content.include?("BEGIN PRIVATE KEY")
      fastlane.app_store_connect_api_key(
        key_id: key_id,
        issuer_id: issuer_id,
        key_content: key_content,
        is_key_content_base64: is_base64
      )
    else
      raise "Provide either ASC_KEY_PATH or ASC_KEY_CONTENT for App Store Connect authentication."
    end
  end

  def next_ios_build_number(fastlane, bundle_identifier:, api_key:, version: nil)
    params = {
      app_identifier: bundle_identifier,
      api_key: api_key,
      initial_build_number: 0
    }
    params[:version] = version if version && !version.to_s.strip.empty?

    latest_tf = fastlane.latest_testflight_build_number(**params).to_i
    latest_tf + 1
  end

  def setup_ios_signing(
    fastlane,
    bundle_identifier:,
    match_type:,
    match_git_url:,
    api_key:,
    extra_bundle_identifiers: [],
    team_id: nil,
    readonly: true,
    force: false,
    git_branch: nil,
    git_basic_authorization: nil,
    keychain_name: nil,
    keychain_password: nil
  )
    has_keychain_name = keychain_name && !keychain_name.to_s.strip.empty?
    has_keychain_password = keychain_password && !keychain_password.to_s.strip.empty?

    if has_keychain_name
      raise "keychain_password is required when keychain_name is set." unless has_keychain_password

      fastlane.create_keychain(
        name: keychain_name,
        password: keychain_password,
        default_keychain: false,
        unlock: true,
        timeout: 3600,
        lock_when_sleeps: false,
        add_to_search_list: true
      )
    elsif ENV["CI"] == "true"
      fastlane.setup_ci(force: true)
    end

    identifiers = ([bundle_identifier] + Array(extra_bundle_identifiers))
                  .map { |id| id.to_s.strip }
                  .reject(&:empty?)
                  .uniq
    app_identifier = identifiers.length == 1 ? identifiers.first : identifiers

    match_params = {
      type: match_type,
      app_identifier: app_identifier,
      git_url: match_git_url,
      readonly: readonly,
      api_key: api_key
    }
    match_params[:force] = true if force
    match_params[:team_id] = team_id if team_id && !team_id.to_s.strip.empty?
    match_params[:git_branch] = git_branch if git_branch && !git_branch.to_s.strip.empty?
    if git_basic_authorization && !git_basic_authorization.to_s.strip.empty?
      match_params[:git_basic_authorization] = git_basic_authorization
    end
    match_params[:keychain_name] = keychain_name if has_keychain_name
    match_params[:keychain_password] = keychain_password if has_keychain_password

    fastlane.match(**match_params)
  end

  def build_ios_ipa(
    fastlane,
    workspace:,
    scheme:,
    export_method:,
    output_directory:,
    output_name:,
    xcodeproj: nil,
    bundle_identifier: nil,
    extensions: [],
    match_type: "appstore",
    team_id: nil,
    build_number: nil,
    configuration: "Release"
  )
    resolved_xcodeproj =
      if xcodeproj && !xcodeproj.to_s.strip.empty?
        xcodeproj
      elsif workspace && workspace.to_s.end_with?(".xcworkspace")
        workspace.to_s.sub(/\.xcworkspace\z/, ".xcodeproj")
      end

    if build_number
      inc_params = { build_number: build_number.to_s }
      inc_params[:xcodeproj] = resolved_xcodeproj if resolved_xcodeproj && !resolved_xcodeproj.strip.empty?
      fastlane.increment_build_number(**inc_params)
    end

    normalized_extensions = Array(extensions).map do |ext|
      target = (ext["target"] || ext[:target]).to_s.strip
      ext_bundle_id = (ext["bundleIdentifier"] || ext[:bundleIdentifier] || ext[:bundle_identifier]).to_s.strip
      if target.empty? || ext_bundle_id.empty?
        raise "Each iOS extension must specify non-empty 'target' and 'bundleIdentifier'."
      end

      { target: target, bundle_identifier: ext_bundle_id }
    end

    export_options = nil
    if bundle_identifier && !bundle_identifier.to_s.strip.empty?
      profile_name = ENV["sigh_#{bundle_identifier}_#{match_type}_profile-name"]
      resolved_team_id =
        if team_id && !team_id.to_s.strip.empty?
          team_id
        else
          ENV["sigh_#{bundle_identifier}_#{match_type}_team-id"]
        end

      if profile_name && !profile_name.strip.empty?
        provisioning_profiles = {
          bundle_identifier => profile_name
        }

        if resolved_xcodeproj && !resolved_xcodeproj.strip.empty?
          signing_params = {
            use_automatic_signing: false,
            path: resolved_xcodeproj,
            bundle_identifier: bundle_identifier,
            code_sign_identity: "Apple Distribution",
            profile_name: profile_name,
            build_configurations: [configuration]
          }
          signing_params[:targets] = [scheme] unless normalized_extensions.empty?
          signing_params[:team_id] = resolved_team_id if resolved_team_id && !resolved_team_id.strip.empty?
          fastlane.update_code_signing_settings(**signing_params)
        end

        normalized_extensions.each do |ext|
          ext_bundle_id = ext[:bundle_identifier]
          ext_profile_name = ENV["sigh_#{ext_bundle_id}_#{match_type}_profile-name"]
          if ext_profile_name.nil? || ext_profile_name.strip.empty?
            raise "Missing provisioning profile for iOS extension '#{ext[:target]}' (#{ext_bundle_id}). " \
                  "Run fastlane match (#{match_type}) for all app and extension bundle identifiers."
          end

          ext_team_id =
            if resolved_team_id && !resolved_team_id.strip.empty?
              resolved_team_id
            else
              ENV["sigh_#{ext_bundle_id}_#{match_type}_team-id"]
            end

          if resolved_xcodeproj && !resolved_xcodeproj.strip.empty?
            ext_signing_params = {
              use_automatic_signing: false,
              path: resolved_xcodeproj,
              targets: [ext[:target]],
              bundle_identifier: ext_bundle_id,
              code_sign_identity: "Apple Distribution",
              profile_name: ext_profile_name,
              build_configurations: [configuration]
            }
            ext_signing_params[:team_id] = ext_team_id if ext_team_id && !ext_team_id.strip.empty?
            fastlane.update_code_signing_settings(**ext_signing_params)
          end

          provisioning_profiles[ext_bundle_id] = ext_profile_name
        end

        export_options = {
          signingStyle: "manual",
          provisioningProfiles: provisioning_profiles
        }
      end
    end

    gym_params = {
      workspace: workspace,
      scheme: scheme,
      configuration: configuration,
      export_method: export_method,
      output_directory: output_directory,
      output_name: output_name,
      clean: true
    }
    gym_params[:export_options] = export_options if export_options

    fastlane.gym(**gym_params)
  end

  def upload_ios_ipa(
    fastlane,
    ipa_path:,
    uploader: "pilot",
    api_key: nil,
    bundle_identifier: nil,
    testflight_groups: nil,
    changelog: nil,
    skip_waiting_for_build_processing: true
  )
    raise "iOS artifact not found at #{ipa_path}" unless File.exist?(ipa_path)

    case uploader.to_s
    when "pilot"
      pilot_params = {
        ipa: ipa_path,
        api_key: api_key,
        distribute_external: false,
        submit_beta_review: false,
        skip_waiting_for_build_processing: skip_waiting_for_build_processing
      }
      pilot_params[:app_identifier] = bundle_identifier if bundle_identifier
      pilot_params[:groups] = testflight_groups if testflight_groups && !testflight_groups.empty?
      pilot_params[:changelog] = changelog if changelog && !changelog.to_s.strip.empty?
      fastlane.pilot(**pilot_params)
    when "altool"
      key_id = require_env!("ASC_KEY_ID")
      issuer_id = require_env!("ASC_ISSUER_ID")
      cmd = [
        "xcrun", "altool", "--upload-app",
        "-f", ipa_path,
        "-t", "ios",
        "--apiKey", key_id,
        "--apiIssuer", issuer_id
      ]
      key_dir = ENV["API_PRIVATE_KEYS_DIR"]
      if (key_dir.nil? || key_dir.strip.empty?) && ENV["ASC_KEY_PATH"] && !ENV["ASC_KEY_PATH"].strip.empty?
        key_dir = File.dirname(File.expand_path(ENV["ASC_KEY_PATH"]))
      end
      if key_dir && !key_dir.strip.empty?
        fastlane.sh("API_PRIVATE_KEYS_DIR=#{Shellwords.escape(key_dir)} #{Shellwords.join(cmd)}")
      else
        fastlane.sh(Shellwords.join(cmd))
      end
    else
      raise "Unsupported iOS uploader '#{uploader}'. Expected 'pilot' or 'altool'."
    end
  end

  def next_android_version_code(fastlane, package_name:, json_key:, tracks: DEFAULT_ANDROID_TRACKS)
    max_code = 0
    tracks.each do |track|
      codes = fastlane.google_play_track_version_codes(
        package_name: package_name,
        json_key: json_key,
        track: track
      )
      track_max = Array(codes).map(&:to_i).max || 0
      max_code = track_max if track_max > max_code
    end
    max_code + 1
  end

  def build_android_artifact(
    fastlane,
    keystore_path:,
    keystore_password:,
    key_alias:,
    key_password:,
    project_dir: "android",
    task: "bundleRelease",
    version_code: nil
  )
    raise "Android keystore file not found at #{keystore_path}" unless File.exist?(keystore_path)

    properties = {
      "android.injected.signing.store.file" => File.expand_path(keystore_path),
      "android.injected.signing.store.password" => keystore_password,
      "android.injected.signing.key.alias" => key_alias,
      "android.injected.signing.key.password" => key_password
    }
    properties["android.injected.version.code"] = version_code.to_i if version_code

    fastlane.gradle(
      project_dir: project_dir,
      task: task,
      properties: properties,
      print_command: false
    )
  end

  def upload_android_artifact(
    fastlane,
    package_name:,
    json_key:,
    track:,
    aab_path: nil,
    apk_path: nil,
    release_status: "completed",
    skip_upload_metadata: true,
    skip_upload_images: true,
    skip_upload_screenshots: true
  )
    if aab_path.nil? && apk_path.nil?
      raise "Provide either aab_path or apk_path when uploading an Android artifact."
    end
    raise "Android AAB not found at #{aab_path}" if aab_path && !File.exist?(aab_path)
    raise "Android APK not found at #{apk_path}" if apk_path && !File.exist?(apk_path)

    supply_params = {
      package_name: package_name,
      json_key: json_key,
      track: track,
      release_status: release_status,
      skip_upload_metadata: skip_upload_metadata,
      skip_upload_images: skip_upload_images,
      skip_upload_screenshots: skip_upload_screenshots
    }
    supply_params[:aab] = aab_path if aab_path
    supply_params[:apk] = apk_path if apk_path

    fastlane.supply(**supply_params)
  end

  # Registers standardized `ios` and `android` lanes on a consumer Fastfile.
  def register_lanes!(ctx)
    ctx.platform :ios do
      ctx.desc "Lookup next monotonically increasing iOS build number from App Store Connect"
      ctx.lane :lookup_build_number do |options|
        config = MobileShared.load_release_config(options[:config])
        channel = options[:channel] || MobileShared.require_env!("MOBILE_RELEASE_CHANNEL")
        ios_cfg = MobileShared.channel_config(config, channel).fetch("ios")
        api_key = MobileShared.load_asc_api_key(ctx)
        next_number = MobileShared.next_ios_build_number(
          ctx,
          bundle_identifier: ios_cfg.fetch("bundleIdentifier"),
          api_key: api_key,
          version: options[:version]
        )
        puts "MOBILE_SHARED_NEXT_BUILD_NUMBER=#{next_number}"
        next_number
      end

      ctx.desc "Build a signed iOS .ipa locally using Fastlane match + gym"
      ctx.lane :build do |options|
        config = MobileShared.load_release_config(options[:config])
        channel = options[:channel] || MobileShared.require_env!("MOBILE_RELEASE_CHANNEL")
        ios_cfg = MobileShared.channel_config(config, channel).fetch("ios")
        ios_global = config.fetch("ios", {})
        api_key = MobileShared.load_asc_api_key(ctx)

        env_match_url = ENV["MATCH_GIT_URL"]
        match_git_url =
          if env_match_url && !env_match_url.strip.empty?
            env_match_url.strip
          else
            ios_global["matchGitUrl"] || MobileShared.require_env!("MATCH_GIT_URL")
          end

        bundle_id = ios_cfg.fetch("bundleIdentifier")
        extensions = ios_cfg.fetch("extensions", [])
        extension_bundle_ids = extensions.map { |ext| ext.fetch("bundleIdentifier") }
        match_type = ios_cfg.fetch("matchType", "appstore")
        team_id = ios_global["teamId"] || ENV["APPLE_TEAM_ID"]

        MobileShared.setup_ios_signing(
          ctx,
          bundle_identifier: bundle_id,
          extra_bundle_identifiers: extension_bundle_ids,
          match_type: match_type,
          match_git_url: match_git_url,
          api_key: api_key,
          team_id: team_id,
          readonly: true,
          git_branch: ios_global["matchGitBranch"],
          git_basic_authorization: ENV["MATCH_GIT_BASIC_AUTHORIZATION"],
          keychain_name: ENV["MATCH_KEYCHAIN_NAME"],
          keychain_password: ENV["MATCH_KEYCHAIN_PASSWORD"]
        )

        output_dir = options[:output_dir] || ENV.fetch("MOBILE_RELEASE_OUTPUT_DIR", "build/ios")
        output_name = options[:output_name] || "#{ios_cfg.fetch('scheme')}.ipa"

        MobileShared.build_ios_ipa(
          ctx,
          workspace: options[:workspace] || ios_cfg.fetch("workspace"),
          xcodeproj: options[:xcodeproj] || ios_cfg["xcodeproj"],
          scheme: ios_cfg.fetch("scheme"),
          export_method: ios_cfg.fetch("exportMethod", "app-store"),
          output_directory: output_dir,
          output_name: output_name,
          bundle_identifier: bundle_id,
          extensions: extensions,
          match_type: match_type,
          team_id: team_id,
          build_number: options[:build_number] || ENV["MOBILE_RELEASE_BUILD_NUMBER"]
        )
      end

      ctx.desc "Generate or refresh Fastlane match signing profiles for app and extension bundle IDs"
      ctx.lane :sync_signing do |options|
        config = MobileShared.load_release_config(options[:config])
        channel = options[:channel] || MobileShared.require_env!("MOBILE_RELEASE_CHANNEL")
        ios_cfg = MobileShared.channel_config(config, channel).fetch("ios")
        ios_global = config.fetch("ios", {})
        api_key = MobileShared.load_asc_api_key(ctx)

        env_match_url = ENV["MATCH_GIT_URL"]
        match_git_url =
          if env_match_url && !env_match_url.strip.empty?
            env_match_url.strip
          else
            ios_global["matchGitUrl"] || MobileShared.require_env!("MATCH_GIT_URL")
          end

        bundle_id = ios_cfg.fetch("bundleIdentifier")
        extensions = ios_cfg.fetch("extensions", [])
        extension_bundle_ids = extensions.map { |ext| ext.fetch("bundleIdentifier") }
        match_type = ios_cfg.fetch("matchType", "appstore")
        team_id = ios_global["teamId"] || ENV["APPLE_TEAM_ID"]
        force = options[:force] == true || options[:force].to_s == "true"

        MobileShared.setup_ios_signing(
          ctx,
          bundle_identifier: bundle_id,
          extra_bundle_identifiers: extension_bundle_ids,
          match_type: match_type,
          match_git_url: match_git_url,
          api_key: api_key,
          team_id: team_id,
          readonly: false,
          force: force,
          git_branch: ios_global["matchGitBranch"],
          git_basic_authorization: ENV["MATCH_GIT_BASIC_AUTHORIZATION"],
          keychain_name: ENV["MATCH_KEYCHAIN_NAME"],
          keychain_password: ENV["MATCH_KEYCHAIN_PASSWORD"]
        )
      end

      ctx.desc "Upload a pre-built, SHA-verified iOS .ipa directly via pilot or xcrun altool"
      ctx.lane :submit do |options|
        config = MobileShared.load_release_config(options[:config])
        channel = options[:channel] || MobileShared.require_env!("MOBILE_RELEASE_CHANNEL")
        ios_cfg = MobileShared.channel_config(config, channel).fetch("ios")
        ipa_path = options[:ipa] || MobileShared.require_env!("MOBILE_RELEASE_ARTIFACT_PATH")
        uploader = options[:uploader] || ios_cfg.fetch("uploader", "pilot")
        api_key = uploader == "pilot" ? MobileShared.load_asc_api_key(ctx) : nil
        wait_for_processing = ios_cfg.fetch("waitForProcessing", false)

        MobileShared.upload_ios_ipa(
          ctx,
          ipa_path: ipa_path,
          uploader: uploader,
          api_key: api_key,
          bundle_identifier: ios_cfg.fetch("bundleIdentifier"),
          testflight_groups: ios_cfg["testflightGroups"],
          changelog: options[:changelog],
          skip_waiting_for_build_processing: !wait_for_processing
        )
      end
    end

    ctx.platform :android do
      ctx.desc "Lookup next monotonically increasing Android versionCode from Google Play"
      ctx.lane :lookup_build_number do |options|
        config = MobileShared.load_release_config(options[:config])
        channel = options[:channel] || MobileShared.require_env!("MOBILE_RELEASE_CHANNEL")
        android_cfg = MobileShared.channel_config(config, channel).fetch("android")
        android_global = config.fetch("android", {})
        json_key_env = android_global.fetch("serviceAccountJsonPathEnv", "GOOGLE_PLAY_JSON_KEY_PATH")
        json_key = MobileShared.require_env!(json_key_env)

        next_code = MobileShared.next_android_version_code(
          ctx,
          package_name: android_cfg.fetch("applicationId"),
          json_key: json_key
        )
        puts "MOBILE_SHARED_NEXT_BUILD_NUMBER=#{next_code}"
        next_code
      end

      ctx.desc "Build a signed Android .aab/.apk locally using Gradle"
      ctx.lane :build do |options|
        config = MobileShared.load_release_config(options[:config])
        channel = options[:channel] || MobileShared.require_env!("MOBILE_RELEASE_CHANNEL")
        android_cfg = MobileShared.channel_config(config, channel).fetch("android")
        android_global = config.fetch("android", {})

        keystore_path = MobileShared.require_env!(android_global.fetch("keystorePathEnv", "ANDROID_KEYSTORE_PATH"))
        keystore_password = MobileShared.require_env!(android_global.fetch("keystorePasswordEnv", "ANDROID_KEYSTORE_PASSWORD"))
        key_alias = MobileShared.require_env!(android_global.fetch("keyAliasEnv", "ANDROID_KEY_ALIAS"))
        key_password = MobileShared.require_env!(android_global.fetch("keyPasswordEnv", "ANDROID_KEY_PASSWORD"))

        MobileShared.build_android_artifact(
          ctx,
          project_dir: options[:project_dir] || android_global.fetch("projectDir", "android"),
          task: options[:task] || android_cfg.fetch("gradleTask", "bundleRelease"),
          version_code: options[:build_number] || ENV["MOBILE_RELEASE_BUILD_NUMBER"],
          keystore_path: keystore_path,
          keystore_password: keystore_password,
          key_alias: key_alias,
          key_password: key_password
        )
      end

      ctx.desc "Upload a pre-built, SHA-verified Android .aab/.apk directly to Google Play via supply"
      ctx.lane :submit do |options|
        config = MobileShared.load_release_config(options[:config])
        channel = options[:channel] || MobileShared.require_env!("MOBILE_RELEASE_CHANNEL")
        android_cfg = MobileShared.channel_config(config, channel).fetch("android")
        android_global = config.fetch("android", {})
        json_key_env = android_global.fetch("serviceAccountJsonPathEnv", "GOOGLE_PLAY_JSON_KEY_PATH")
        json_key = MobileShared.require_env!(json_key_env)
        artifact_path = options[:artifact] || MobileShared.require_env!("MOBILE_RELEASE_ARTIFACT_PATH")

        is_apk = artifact_path.end_with?(".apk")
        MobileShared.upload_android_artifact(
          ctx,
          package_name: android_cfg.fetch("applicationId"),
          json_key: json_key,
          track: options[:track] || android_cfg.fetch("track", "internal"),
          aab_path: is_apk ? nil : artifact_path,
          apk_path: is_apk ? artifact_path : nil,
          release_status: options[:release_status] || android_cfg.fetch("releaseStatus", "completed")
        )
      end
    end
  end
end
