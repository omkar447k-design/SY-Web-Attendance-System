import React, { useRef, useState, useEffect } from 'react';

export function PinInput({
  length = 4,
  value,
  onChange,
  onComplete,
  disabled = false,
  autoFocus = true,
  resetSignal = 0
}) {
  const [internalDigits, setInternalDigits] = useState(Array(length).fill(''));
  const inputRefs = useRef([]);

  // Sync external value or reset signal cleanly
  useEffect(() => {
    if (typeof value === 'string') {
      const chars = value.replace(/\D/g, '').slice(0, length).split('');
      const next = Array(length)
        .fill('')
        .map((_, idx) => chars[idx] || '');
      setInternalDigits(next);
    }
  }, [value, length]);

  useEffect(() => {
    if (resetSignal > 0) {
      setInternalDigits(Array(length).fill(''));
      if (onChange) onChange('');
      if (autoFocus && !disabled) {
        inputRefs.current[0]?.focus();
      }
    }
  }, [resetSignal, length, autoFocus, disabled]);

  useEffect(() => {
    if (autoFocus && inputRefs.current[0] && !disabled) {
      inputRefs.current[0].focus();
    }
  }, [autoFocus, disabled]);

  const updateDigits = (newDigits) => {
    setInternalDigits(newDigits);
    const fullPin = newDigits.join('');
    if (onChange) onChange(fullPin);
    if (fullPin.length === length && !newDigits.includes('') && onComplete) {
      onComplete(fullPin);
    }
  };

  const handleChange = (index, rawVal) => {
    if (disabled) return;
    const cleanVal = rawVal.replace(/\D/g, '').slice(-1);

    const newDigits = [...internalDigits];
    newDigits[index] = cleanVal;

    if (navigator.vibrate) {
      navigator.vibrate(15);
    }

    if (cleanVal && index < length - 1) {
      inputRefs.current[index + 1]?.focus();
    }

    updateDigits(newDigits);
  };

  const handleKeyDown = (index, e) => {
    if (e.key === 'Backspace') {
      if (internalDigits[index]) {
        const newDigits = [...internalDigits];
        newDigits[index] = '';
        updateDigits(newDigits);
      } else if (index > 0) {
        inputRefs.current[index - 1]?.focus();
      }
    } else if (e.key === 'ArrowLeft' && index > 0) {
      inputRefs.current[index - 1]?.focus();
    } else if (e.key === 'ArrowRight' && index < length - 1) {
      inputRefs.current[index + 1]?.focus();
    }
  };

  const handlePaste = (e) => {
    e.preventDefault();
    if (disabled) return;
    const pasteData = e.clipboardData.getData('text').replace(/\D/g, '').slice(0, length);
    if (!pasteData) return;

    const newDigits = Array(length).fill('');
    for (let i = 0; i < pasteData.length; i++) {
      newDigits[i] = pasteData[i];
    }

    const focusIdx = Math.min(pasteData.length, length - 1);
    inputRefs.current[focusIdx]?.focus();
    updateDigits(newDigits);
  };

  return (
    <div
      className="flex justify-center items-center space-x-2.5 xs:space-x-3 sm:space-x-4 my-4 max-w-full"
      onPaste={handlePaste}
    >
      {Array(length)
        .fill(0)
        .map((_, i) => (
          <input
            key={i}
            ref={(el) => (inputRefs.current[i] = el)}
            type="text"
            inputMode="numeric"
            pattern="[0-9]*"
            maxLength={1}
            value={internalDigits[i]}
            onChange={(e) => handleChange(i, e.target.value)}
            onKeyDown={(e) => handleKeyDown(i, e)}
            disabled={disabled}
            className={`w-12 h-14 xs:w-14 xs:h-16 sm:w-16 sm:h-20 text-center text-2xl xs:text-3xl sm:text-4xl font-black transition-all duration-100 outline-none select-none border-2
            ${
              internalDigits[i]
                ? 'border-black bg-sky-50 text-black shadow-none ring-2 ring-sky-500'
                : 'border-slate-400 bg-white text-black focus:border-black focus:bg-white focus:ring-2 focus:ring-sky-400'
            }
            ${disabled ? 'opacity-40 cursor-not-allowed' : 'cursor-text hover:border-slate-600'}
          `}
          />
        ))}
    </div>
  );
}
