# frozen_string_literal: true

require "minitest/autorun"
require "json"
require "tmpdir"
require_relative "../lib/mobile_shared"

# Stub Fastfile DSL context that records every Fastlane action call and raises
# immediately if an action is invoked on the wrong receiver (e.g. MobileShared).
class StubFastfileContext
  attr_reader :calls, :lanes

  def initialize(play_codes: [100], tf_build: 42)
    @calls = []
    @lanes = {}
    @current_platform = nil
    @play_codes = play_codes
    @tf_build = tf_build
  end

  def platform(name)
    prev = @current_platform
    @current_platform = name
    yield
  ensure
    @current_platform = prev
  end

  def desc(_text); end

  def lane(name, &block)
    @lanes[[@current_platform, name]] = block
  end

  def run_lane(platform_name, lane_name, options = {})
    block = @lanes.fetch([platform_name, lane_name])
    block.call(options)
  end

  def app_store_connect_api_key(**kwargs)
    @calls << [:app_store_connect_api_key, kwargs]
    { key_id: kwargs[:key_id] }
  end

  def latest_testflight_build_number(**kwargs)
    @calls << [:latest_testflight_build_number, kwargs]
    @tf_build
  end

  def setup_ci(**kwargs)
    if kwargs.key?(:keychain_password)
      raise ArgumentError, "setup_ci does not accept keychain_password"
    end
    @calls << [:setup_ci, kwargs]
  end

  def create_keychain(**kwargs)
    @calls << [:create_keychain, kwargs]
  end

  def match(**kwargs)
    @calls << [:match, kwargs]
    Array(kwargs[:app_identifier]).each do |id|
      ENV["sigh_#{id}_#{kwargs[:type]}_profile-name"] = "match AppStore #{id}"
      ENV["sigh_#{id}_#{kwargs[:type]}_team-id"] = kwargs[:team_id] || "TEAM999999"
    end
  end

  def increment_build_number(**kwargs)
    @calls << [:increment_build_number, kwargs]
  end

  def update_code_signing_settings(**kwargs)
    @calls << [:update_code_signing_settings, kwargs]
  end

  def gym(**kwargs)
    @calls << [:gym, kwargs]
  end

  def pilot(**kwargs)
    @calls << [:pilot, kwargs]
  end

  def sh(cmd)
    @calls << [:sh, cmd]
  end

  def google_play_track_version_codes(**kwargs)
    @calls << [:google_play_track_version_codes, kwargs]
    @play_codes
  end

  def gradle(**kwargs)
    @calls << [:gradle, kwargs]
  end

  def supply(**kwargs)
    @calls << [:supply, kwargs]
  end
end

class MobileSharedFastlaneTest < Minitest::Test
  def setup
    @orig_env = ENV.to_h
    @tmpdir = Dir.mktmpdir("mobile-shared-fastlane-test-")
    @config_path = File.join(@tmpdir, "mobile-release.config.json")
    @keystore_path = File.join(@tmpdir, "release.keystore")
    @play_json_path = File.join(@tmpdir, "play.json")
    @asc_key_path = File.join(@tmpdir, "AuthKey.p8")
    @ipa_path = File.join(@tmpdir, "Example.ipa")
    @aab_path = File.join(@tmpdir, "app-release.aab")

    File.write(@keystore_path, "dummy-keystore")
    File.write(@play_json_path, "{}")
    File.write(@asc_key_path, "-----BEGIN PRIVATE KEY-----\nTEST\n-----END PRIVATE KEY-----\n")
    File.write(@ipa_path, "dummy-ipa")
    File.write(@aab_path, "dummy-aab")

    File.write(
      @config_path,
      JSON.generate(
        {
          "appName" => "ExampleApp",
          "ios" => {
            "matchGitUrl" => "git@github.com:example-org/certs.git",
            "teamId" => "ABCDE12345"
          },
          "android" => {
            "projectDir" => "android"
          },
          "channels" => {
            "preview" => {
              "ios" => {
                "bundleIdentifier" => "com.example.app.preview",
                "scheme" => "ExampleAppPreview",
                "workspace" => "ios/ExampleAppPreview.xcworkspace",
                "matchType" => "appstore",
                "exportMethod" => "app-store",
                "uploader" => "pilot",
                "testflightGroups" => ["Internal Testers"]
              },
              "android" => {
                "applicationId" => "com.example.app.preview",
                "gradleTask" => "bundleRelease",
                "track" => "internal"
              }
            }
          }
        }
      )
    )

    ENV["CI"] = "true"
    ENV["ASC_KEY_ID"] = "KEY1234567"
    ENV["ASC_ISSUER_ID"] = "issuer-uuid"
    ENV["ASC_KEY_PATH"] = @asc_key_path
    ENV["MATCH_KEYCHAIN_NAME"] = "ci_tmp_123.keychain"
    ENV["MATCH_KEYCHAIN_PASSWORD"] = "super-secret"
    ENV["ANDROID_KEYSTORE_PATH"] = @keystore_path
    ENV["ANDROID_KEYSTORE_PASSWORD"] = "store-pass"
    ENV["ANDROID_KEY_ALIAS"] = "upload"
    ENV["ANDROID_KEY_PASSWORD"] = "key-pass"
    ENV["GOOGLE_PLAY_JSON_KEY_PATH"] = @play_json_path
  end

  def teardown
    ENV.replace(@orig_env)
    FileUtils.rm_rf(@tmpdir) if defined?(FileUtils)
    system("rm", "-rf", @tmpdir)
  end

  def test_ios_lookup_build_number_invokes_fastfile_context
    ctx = StubFastfileContext.new(tf_build: 41)
    MobileShared.register_lanes!(ctx)

    result = ctx.run_lane(:ios, :lookup_build_number, config: @config_path, channel: "preview")
    assert_equal 42, result
    assert_equal %i[app_store_connect_api_key latest_testflight_build_number], ctx.calls.map(&:first)
  end

  def test_ios_build_creates_per_run_keychain_and_configures_manual_signing
    ctx = StubFastfileContext.new
    MobileShared.register_lanes!(ctx)

    ctx.run_lane(:ios, :build, config: @config_path, channel: "preview", build_number: "43")

    action_names = ctx.calls.map(&:first)
    refute_includes action_names, :setup_ci
    assert_equal(
      %i[
        app_store_connect_api_key
        create_keychain
        match
        increment_build_number
        update_code_signing_settings
        gym
      ],
      action_names
    )

    keychain_call = ctx.calls.find { |name, _| name == :create_keychain }[1]
    assert_equal "ci_tmp_123.keychain", keychain_call[:name]
    assert_equal "super-secret", keychain_call[:password]
    assert_equal false, keychain_call[:default_keychain]
    assert_equal true, keychain_call[:unlock]

    signing_call = ctx.calls.find { |name, _| name == :update_code_signing_settings }[1]
    assert_equal "ios/ExampleAppPreview.xcodeproj", signing_call[:path]
    assert_equal false, signing_call[:use_automatic_signing]
    assert_equal "ABCDE12345", signing_call[:team_id]
    assert_equal "match AppStore com.example.app.preview", signing_call[:profile_name]

    gym_call = ctx.calls.find { |name, _| name == :gym }[1]
    assert_equal(
      {
        signingStyle: "manual",
        provisioningProfiles: {
          "com.example.app.preview" => "match AppStore com.example.app.preview"
        }
      },
      gym_call[:export_options]
    )
  end

  def test_ios_build_signs_app_and_extensions_with_match_and_export_options
    ext_config = File.join(@tmpdir, "ext-release.config.json")
    File.write(
      ext_config,
      JSON.generate(
        {
          "appName" => "TimeCalendar",
          "ios" => {
            "matchGitUrl" => "git@github.com:example-org/certs.git",
            "teamId" => "ABCDE12345"
          },
          "channels" => {
            "preview" => {
              "ios" => {
                "bundleIdentifier" => "fr.samuelprak.timecalendar",
                "scheme" => "TimeCalendar",
                "workspace" => "ios/TimeCalendar.xcworkspace",
                "xcodeproj" => "ios/TimeCalendar.xcodeproj",
                "matchType" => "appstore",
                "exportMethod" => "app-store",
                "extensions" => [
                  {
                    "target" => "TimeCalendarWidget",
                    "bundleIdentifier" => "fr.samuelprak.timecalendar.TimeCalendarWidget"
                  }
                ]
              }
            }
          }
        }
      )
    )

    ctx = StubFastfileContext.new
    MobileShared.register_lanes!(ctx)
    ctx.run_lane(:ios, :build, config: ext_config, channel: "preview", build_number: "99")

    match_call = ctx.calls.find { |name, _| name == :match }[1]
    assert_equal(
      ["fr.samuelprak.timecalendar", "fr.samuelprak.timecalendar.TimeCalendarWidget"],
      match_call[:app_identifier]
    )
    assert_equal true, match_call[:readonly]

    signing_calls = ctx.calls.select { |name, _| name == :update_code_signing_settings }.map { |_, kw| kw }
    assert_equal 2, signing_calls.length
    assert_equal ["TimeCalendar"], signing_calls[0][:targets]
    assert_equal "fr.samuelprak.timecalendar", signing_calls[0][:bundle_identifier]
    assert_equal "match AppStore fr.samuelprak.timecalendar", signing_calls[0][:profile_name]
    assert_equal ["TimeCalendarWidget"], signing_calls[1][:targets]
    assert_equal "fr.samuelprak.timecalendar.TimeCalendarWidget", signing_calls[1][:bundle_identifier]
    assert_equal "match AppStore fr.samuelprak.timecalendar.TimeCalendarWidget", signing_calls[1][:profile_name]

    gym_call = ctx.calls.find { |name, _| name == :gym }[1]
    assert_equal(
      {
        signingStyle: "manual",
        provisioningProfiles: {
          "fr.samuelprak.timecalendar" => "match AppStore fr.samuelprak.timecalendar",
          "fr.samuelprak.timecalendar.TimeCalendarWidget" =>
            "match AppStore fr.samuelprak.timecalendar.TimeCalendarWidget"
        }
      },
      gym_call[:export_options]
    )
  end

  def test_ios_sync_signing_runs_match_writable_for_app_and_extensions
    ext_config = File.join(@tmpdir, "sync-release.config.json")
    File.write(
      ext_config,
      JSON.generate(
        {
          "appName" => "TimeCalendar",
          "ios" => { "matchGitUrl" => "git@github.com:example-org/certs.git" },
          "channels" => {
            "preview" => {
              "ios" => {
                "bundleIdentifier" => "fr.samuelprak.timecalendar",
                "scheme" => "TimeCalendar",
                "workspace" => "ios/TimeCalendar.xcworkspace",
                "extensions" => [
                  {
                    "target" => "TimeCalendarWidget",
                    "bundleIdentifier" => "fr.samuelprak.timecalendar.TimeCalendarWidget"
                  }
                ]
              }
            }
          }
        }
      )
    )

    ctx = StubFastfileContext.new
    MobileShared.register_lanes!(ctx)
    ctx.run_lane(:ios, :sync_signing, config: ext_config, channel: "preview", force: true)

    match_call = ctx.calls.find { |name, _| name == :match }[1]
    assert_equal false, match_call[:readonly]
    assert_equal true, match_call[:force]
    assert_equal(
      ["fr.samuelprak.timecalendar", "fr.samuelprak.timecalendar.TimeCalendarWidget"],
      match_call[:app_identifier]
    )
  end

  def test_ios_build_falls_back_to_setup_ci_without_keychain_password_when_no_keychain_name
    ENV.delete("MATCH_KEYCHAIN_NAME")
    ENV.delete("MATCH_KEYCHAIN_PASSWORD")
    ctx = StubFastfileContext.new
    MobileShared.register_lanes!(ctx)

    ctx.run_lane(:ios, :build, config: @config_path, channel: "preview")
    setup_call = ctx.calls.find { |name, _| name == :setup_ci }[1]
    assert_equal({ force: true }, setup_call)
  end

  def test_ios_submit_invokes_pilot_on_fastfile_context
    ctx = StubFastfileContext.new
    MobileShared.register_lanes!(ctx)

    ctx.run_lane(:ios, :submit, config: @config_path, channel: "preview", ipa: @ipa_path)
    assert_equal %i[app_store_connect_api_key pilot], ctx.calls.map(&:first)
    pilot_call = ctx.calls.find { |name, _| name == :pilot }[1]
    assert_equal @ipa_path, pilot_call[:ipa]
    assert_equal ["Internal Testers"], pilot_call[:groups]
    assert_equal false, pilot_call[:distribute_external]
    assert_equal false, pilot_call[:submit_beta_review]
  end

  def test_android_lookup_build_number_uses_context_and_does_not_swallow_no_method_error
    ctx = StubFastfileContext.new(play_codes: [100])
    MobileShared.register_lanes!(ctx)

    result = ctx.run_lane(:android, :lookup_build_number, config: @config_path, channel: "preview")
    assert_equal 101, result

    broken_ctx = Object.new
    assert_raises(NoMethodError) do
      MobileShared.next_android_version_code(
        broken_ctx,
        package_name: "com.example.app.preview",
        json_key: @play_json_path
      )
    end

    empty_ctx = StubFastfileContext.new(play_codes: [])
    assert_equal 1, MobileShared.next_android_version_code(
      empty_ctx,
      package_name: "com.example.app.preview",
      json_key: @play_json_path
    )

    failing_ctx = Object.new
    failing_ctx.define_singleton_method(:google_play_track_version_codes) do |**_kwargs|
      raise "Google Play API 403 Forbidden"
    end
    assert_raises(RuntimeError) do
      MobileShared.next_android_version_code(
        failing_ctx,
        package_name: "com.example.app.preview",
        json_key: @play_json_path
      )
    end
  end

  def test_android_build_and_submit_invoke_gradle_and_supply_on_fastfile_context
    ctx = StubFastfileContext.new
    MobileShared.register_lanes!(ctx)

    ctx.run_lane(:android, :build, config: @config_path, channel: "preview", build_number: "101")
    ctx.run_lane(:android, :submit, config: @config_path, channel: "preview", artifact: @aab_path)

    assert_equal %i[gradle supply], ctx.calls.map(&:first)
    gradle_call = ctx.calls[0][1]
    assert_equal 101, gradle_call[:properties]["android.injected.version.code"]
    supply_call = ctx.calls[1][1]
    assert_equal @aab_path, supply_call[:aab]
    assert_equal "internal", supply_call[:track]
  end
end
