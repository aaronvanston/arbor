//! One thread, one JavaScriptCore global context. Only the embedded program is evaluated.
//! All inputs (including file names and command results) cross as *values*, never source.
//! This is the public C API of the system framework, also in WebKitGTK on the test host.
use std::{ffi::c_void, ptr, slice};

type Ref = *mut c_void;

#[cfg_attr(target_os = "macos", link(name = "JavaScriptCore", kind = "framework"))]
#[cfg_attr(target_os = "linux", link(name = "javascriptcoregtk-4.1"))]
extern "C" {
    fn JSGlobalContextCreate(class: Ref) -> Ref;
    fn JSGlobalContextRelease(ctx: Ref);
    fn JSStringCreateWithCharacters(chars: *const u16, length: usize) -> Ref;
    fn JSStringGetLength(string: Ref) -> usize;
    fn JSStringGetCharactersPtr(string: Ref) -> *const u16;
    fn JSStringRelease(string: Ref);
    fn JSEvaluateScript(
        ctx: Ref,
        script: Ref,
        this: Ref,
        url: Ref,
        line: i32,
        exception: *mut Ref,
    ) -> Ref;
    fn JSValueIsObject(ctx: Ref, value: Ref) -> bool;
    fn JSObjectIsFunction(ctx: Ref, object: Ref) -> bool;
    fn JSObjectCallAsFunction(
        ctx: Ref,
        function: Ref,
        this: Ref,
        count: usize,
        args: *const Ref,
        exception: *mut Ref,
    ) -> Ref;
    fn JSValueMakeString(ctx: Ref, string: Ref) -> Ref;
    fn JSValueToStringCopy(ctx: Ref, value: Ref, exception: *mut Ref) -> Ref;
    fn JSValueProtect(ctx: Ref, value: Ref);
    fn JSValueUnprotect(ctx: Ref, value: Ref);
}

struct Text(Ref);
impl Text {
    fn new(value: &str) -> Self {
        let units: Vec<_> = value.encode_utf16().collect();
        // SAFETY: the string constructor copies the complete UTF-16 buffer during this call.
        Self(unsafe { JSStringCreateWithCharacters(units.as_ptr(), units.len()) })
    }

    fn to_rust(&self) -> Result<String, &'static str> {
        // SAFETY: self owns a live immutable JSString for the duration of the copy.
        unsafe {
            let len = JSStringGetLength(self.0);
            if len == 0 {
                return Ok(String::new());
            }
            let chars = JSStringGetCharactersPtr(self.0);
            if chars.is_null() {
                return Err("no monitor result");
            }
            String::from_utf16(slice::from_raw_parts(chars, len))
                .map_err(|_| "invalid monitor result")
        }
    }
}
impl Drop for Text {
    fn drop(&mut self) {
        // SAFETY: each Create/Copy reference is owned by exactly one Text.
        unsafe { JSStringRelease(self.0) }
    }
}

pub(super) struct Engine {
    ctx: Ref,
    turn: Ref,
}

impl Engine {
    pub(super) fn new(program: &str) -> Result<Self, &'static str> {
        let source = Text::new(&format!("{program}\n;arborMonitors.turn"));
        let null = ptr::null_mut();
        // SAFETY: the global is owned by this non-Send Engine. Only protect a verified function;
        // the reference stays rooted across calls and is released before the context in Drop.
        unsafe {
            let ctx = JSGlobalContextCreate(null);
            if ctx.is_null() {
                return Err("couldn't create the monitor context");
            }
            let mut exception = null;
            let turn = JSEvaluateScript(ctx, source.0, null, null, 1, &mut exception);
            if !exception.is_null()
                || turn.is_null()
                || !JSValueIsObject(ctx, turn)
                || !JSObjectIsFunction(ctx, turn)
            {
                JSGlobalContextRelease(ctx);
                return Err("couldn't load the embedded monitors");
            }
            JSValueProtect(ctx, turn);
            Ok(Self { ctx, turn })
        }
    }

    pub(super) fn step(&mut self, json: &str) -> Result<String, &'static str> {
        let input = Text::new(json);
        let null = ptr::null_mut();
        // SAFETY: turn belongs to this context, and the argument lives through its only use. On
        // returning to native code JSC drains microtasks; the second call takes their output too.
        unsafe {
            let mut exception = null;
            let arg = JSValueMakeString(self.ctx, input.0);
            JSObjectCallAsFunction(self.ctx, self.turn, null, 1, &arg, &mut exception);
            if !exception.is_null() {
                return Err("monitor turn failed");
            }
            let result =
                JSObjectCallAsFunction(self.ctx, self.turn, null, 0, ptr::null(), &mut exception);
            if result.is_null() || !exception.is_null() {
                return Err("couldn't collect monitor work");
            }
            let text = JSValueToStringCopy(self.ctx, result, &mut exception);
            if text.is_null() {
                return Err("missing monitor result");
            }
            Text(text).to_rust()
        }
    }
}

impl Drop for Engine {
    fn drop(&mut self) {
        // SAFETY: Engine owns both references, on the same thread that created them.
        unsafe {
            JSValueUnprotect(self.ctx, self.turn);
            JSGlobalContextRelease(self.ctx);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn arbitrary_input_is_data_and_the_drain_sees_promise_replies() {
        let program = "let answer; const arborMonitors = { turn(input) { if (!input) return answer; Promise.resolve(input).then(s => answer = s); } }";
        let mut engine = Engine::new(program).unwrap();
        for data in [
            "'); throw 'SECRET' //",
            "\0🪴 ' \\",
            "\nline\u{2028}separator",
        ] {
            assert_eq!(engine.step(data).unwrap(), data);
        }
        assert!(Engine::new("throw 'SECRET'").is_err());
    }
}
