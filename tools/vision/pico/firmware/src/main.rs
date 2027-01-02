#![no_std]
#![no_main]

#[cfg(all(feature = "watchdog-test", any(feature = "flash", feature = "hid")))]
compile_error!("The fault injection image must be RAM only, without HID.");

use hal::{fugit::ExtU32, rom_data::sys_info_api, usb::UsbBus};
use meridian_pico_wire::{
    Board, FrameReader, Packet, ReadEvent, DIAG_PID, FLASH_ID_V3, INPUT_PID, RAM_ID_V3, TEST_ID_V3,
    VID,
};
#[cfg(feature = "hid")]
use meridian_pico_wire::{Instruction, Playback, Progress, Report, Stroke, STATE};
use rp235x_hal as hal;
use usb_device::{device::UsbRev, prelude::*};
#[cfg(feature = "hid")]
use usbd_hid::{
    descriptor::{KeyboardReport, MouseReport, SerializedDescriptor},
    hid_class::HIDClass,
};
use usbd_serial::SerialPort;

#[link_section = ".start_block"]
#[used]
static IMAGE_DEF: hal::block::ImageDef = hal::block::ImageDef::secure_exe();

const _: () = assert!(core::mem::size_of::<Board>() <= 2048);

fn rescue() -> ! {
    // ROM BOOTSEL, with both PICOBOOT and mass storage available. No flash/OTP API.
    hal::rom_data::reboot(2, 10, 0, 0);
    loop {
        core::hint::spin_loop()
    }
}

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    rescue()
}

fn chip_serial(out: &mut [u8; 21]) -> &str {
    let chip = sys_info_api::chip_info().ok().flatten().unwrap();
    out[..5].copy_from_slice(meridian_pico_wire::SERIAL_PREFIX.as_bytes());
    let id = (u64::from(chip.wafer_id) << 32) | u64::from(chip.device_id);
    for i in 0..16 {
        out[5 + i] = b"0123456789ABCDEF"[((id >> (60 - 4 * i)) & 15) as usize];
    }
    core::str::from_utf8(out).unwrap()
}

#[cfg(feature = "hid")]
fn report(k: &HIDClass<'_, UsbBus>, m: &HIDClass<'_, UsbBus>, report: Report) -> bool {
    match report {
        Report::Keys(b) => k.push_raw_input(&b) == Ok(b.len()),
        Report::Mouse(b) => m.push_raw_input(&b) == Ok(b.len()),
    }
}

#[cfg(feature = "hid")]
fn has_output(stroke: &Stroke) -> bool {
    stroke.usages[0] != 0 || stroke.button != 0
}

#[hal::entry]
fn main() -> ! {
    let mut p = hal::pac::Peripherals::take().unwrap();
    // A deliberate ROM RAM-image / flash-update boot also sets the timer bit.
    // Like the SDK, distinguish a normal boot after a real watchdog timeout.
    if p.WATCHDOG.reason().read().timer().bit_is_set()
        && matches!(
            sys_info_api::boot_info()
                .ok()
                .flatten()
                .map(|i| i.boot_type),
            Some(sys_info_api::BootType::Normal) | None
        )
    {
        rescue()
    }
    let mut dog = hal::Watchdog::new(p.WATCHDOG);
    let clocks = hal::clocks::init_clocks_and_plls(
        12_000_000,
        p.XOSC,
        p.CLOCKS,
        p.PLL_SYS,
        p.PLL_USB,
        &mut p.RESETS,
        &mut dog,
    )
    .ok()
    .unwrap();
    let timer = hal::Timer::new_timer0(p.TIMER0, &mut p.RESETS, &clocks);
    dog.start(500.millis());
    let bus = usb_device::bus::UsbBusAllocator::new(UsbBus::new(
        p.USB,
        p.USB_DPRAM,
        clocks.usb_clock,
        true,
        &mut p.RESETS,
    ));
    let mut serial = SerialPort::new(&bus);
    #[cfg(feature = "hid")]
    let (mut keyboard, mut mouse) = (
        HIDClass::new_ep_in(&bus, KeyboardReport::desc(), 1),
        HIDClass::new_ep_in(&bus, MouseReport::desc(), 1),
    );
    let mut id = [0; 21];
    let pid = if cfg!(feature = "hid") {
        INPUT_PID
    } else {
        DIAG_PID
    };
    let mut dev = UsbDeviceBuilder::new(&bus, UsbVidPid(VID, pid))
        .strings(&[StringDescriptors::default()
            .manufacturer("Meridian")
            .product("Meridian Pico 2 W")
            .serial_number(chip_serial(&mut id))])
        .unwrap()
        .usb_rev(UsbRev::Usb200)
        .composite_with_iads()
        .max_packet_size_0(64)
        .unwrap()
        .build();
    let fw = if !cfg!(feature = "hid") {
        TEST_ID_V3
    } else if cfg!(feature = "flash") {
        FLASH_ID_V3
    } else {
        RAM_ID_V3
    };
    let seed = sys_info_api::boot_random().ok().flatten().unwrap().0 as u64;
    let mut board = Board::new(fw, seed);
    let mut rx = FrameReader::new();
    let mut tx = Packet::new();
    let mut written = 0;
    let mut next_status = 0;
    let mut rx_buf = [0; 64];
    let mut was_open = false;
    #[cfg(feature = "hid")]
    let mut playing: Option<Playback> = None;
    #[cfg(feature = "hid")]
    let mut held = Stroke::default();
    #[cfg(feature = "hid")]
    let mut pending_state: Option<Stroke> = None;
    #[cfg(feature = "hid")]
    let mut release_started: Option<u64> = None;
    loop {
        let ms = timer.get_counter().ticks() / 1000;
        #[cfg(feature = "watchdog-test")]
        if ms >= 5000 {
            loop {
                core::hint::spin_loop()
            }
        }
        dog.feed();
        #[cfg(feature = "hid")]
        dev.poll(&mut [&mut serial, &mut keyboard, &mut mouse]);
        #[cfg(not(feature = "hid"))]
        dev.poll(&mut [&mut serial]);
        let configured = dev.state() == UsbDeviceState::Configured;
        let open = configured && serial.dtr();
        #[cfg(feature = "hid")]
        if !configured && (playing.is_some() || has_output(&held)) {
            rescue()
        }
        if was_open && !open {
            board.disconnect();
            rx.reset();
            tx.clear();
            written = 0;
        }
        was_open = open;
        // BOOTSEL via the SDK-compatible CDC line coding. RAM images also have a hard return deadline.
        let reset = (configured && serial.line_coding().data_rate() == 1200)
            || (!cfg!(feature = "flash") && ms >= 600_000);
        if reset {
            board.disconnect();
        }
        let was_granted = board.granted();
        board.tick(ms);
        if was_granted && !board.granted() && !tx.bytes().is_empty() {
            tx.clear();
            written = 0;
        }
        #[cfg(feature = "hid")]
        if let Some(play) = &mut playing {
            if tx.bytes().is_empty() || !board.pending() {
                match play.tick(ms, board.pending(), |r| report(&keyboard, &mouse, r)) {
                    Progress::Committed => {
                        let Some(state) = pending_state.take() else {
                            rescue()
                        };
                        held = state;
                        board.released(ms, &mut tx);
                        playing = None;
                    }
                    Progress::Released => {
                        pending_state = None;
                        board.released(ms, &mut tx);
                        playing = None;
                    }
                    Progress::Moved(step) => board.moved(step, &mut tx),
                    Progress::Cancelled => {
                        playing = None;
                        pending_state = None;
                        held = Stroke::default();
                        release_started = None;
                        board.disconnect();
                        tx.clear();
                        written = 0;
                    }
                    Progress::Fault => rescue(),
                    Progress::Busy => {}
                }
            }
        }
        #[cfg(feature = "hid")]
        if playing.is_none()
            && has_output(&held)
            && (!board.granted() || board.held_state() != Some(held))
        {
            if board.granted() || board.pending() {
                board.disconnect();
                tx.clear();
                written = 0;
            }
            let released = report(&keyboard, &mouse, Report::Keys([0; 8]))
                && report(&keyboard, &mouse, Report::Mouse([0; 5]));
            if released {
                held = Stroke::default();
                release_started = None;
            } else {
                let start = *release_started.get_or_insert(ms);
                if ms.saturating_sub(start) >= 25 {
                    rescue()
                }
                continue;
            }
        }
        if reset {
            rescue()
        }
        if !open {
            continue;
        }
        if tx.bytes().is_empty() {
            rx.begin_read();
            if let Ok(n) = serial.read(&mut rx_buf) {
                for b in &rx_buf[..n] {
                    match rx.push(*b, ms, &mut board, &mut tx) {
                        None => {}
                        Some(ReadEvent::Hello) => {
                            next_status = ms + 30;
                        }
                        Some(ReadEvent::Stop) => {
                            board.disconnect();
                            tx.clear();
                            written = 0;
                            rx.reset();
                            break;
                        }
                        Some(ReadEvent::Command(command)) => {
                            #[cfg(feature = "hid")]
                            {
                                let mut terminal = false;
                                match command {
                                    Instruction::Start(s) if playing.is_none() => {
                                        let state = s.motion == STATE;
                                        if let Some(play) = Playback::start_v3(s, held, ms) {
                                            playing = Some(play);
                                            pending_state = state.then_some(s);
                                        } else {
                                            board.disconnect();
                                            tx.clear();
                                            written = 0;
                                            terminal = true;
                                        }
                                    }
                                    Instruction::Nudge { step, dx, dy } => {
                                        if !playing
                                            .as_mut()
                                            .is_some_and(|p| p.nudge(step, dx, dy))
                                        {
                                            board.disconnect();
                                            tx.clear();
                                            written = 0;
                                            terminal = true;
                                        }
                                    }
                                    _ => {
                                        board.disconnect();
                                        tx.clear();
                                        written = 0;
                                        terminal = true;
                                    }
                                }
                                if terminal {
                                    rx.reset();
                                    break;
                                }
                            }
                            #[cfg(not(feature = "hid"))]
                            {
                                let _ = command;
                                rescue()
                            }
                        }
                    }
                }
            }
        }
        if tx.bytes().is_empty() && board.connected() && ms >= next_status {
            board.status(&mut tx);
            next_status = ms + 250;
        }
        if !tx.bytes().is_empty() {
            if let Ok(n) = serial.write(&tx.bytes()[written..]) {
                written += n;
                if written == tx.bytes().len() {
                    tx.clear();
                    written = 0;
                }
            }
        }
    }
}
